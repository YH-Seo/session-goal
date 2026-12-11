import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Goal } from '../types'

const goal = atom({ plugin: 'session-goal', key: 'goal' } as const, null)
const isHintHidden = atom(
  { plugin: 'session-goal', key: 'isHintHidden' } as const,
  false,
)
const skipNextJudgement = atom(
  { plugin: 'session-goal', key: 'skipNextJudgement' } as const,
  false,
)
const suggestion = atom(
  { plugin: 'session-goal', key: 'suggestion' } as const,
  null,
)
const hasSuggested = atom(
  { plugin: 'session-goal', key: 'hasSuggested' } as const,
  false,
)
const isSuggesting = atom(
  { plugin: 'session-goal', key: 'isSuggesting' } as const,
  false,
)
const suggestTries = atom(
  { plugin: 'session-goal', key: 'suggestTries' } as const,
  0,
)

// A first message is often too short to tell the goal, so a NONE reply tries
// again after the next answered turn, up to this many model calls a session.
export const MAX_SUGGEST_TRIES = 3

// $.state lives only while the app runs; mirror what must outlast a restart.
type Saved = {
  goal: Goal | null
  isHintHidden: boolean
  hasSuggested: boolean
  /** Inference calls made so far; absent before 0.9.0. */
  suggestTries?: number
  /** The inferred goal still waiting for set or skip; absent before 0.9.0. */
  suggestion?: string | null
  /** When this row was last written (ms since the epoch); absent before 0.5.0. */
  updatedAt?: number
}

const STORE_PREFIX = 'session:'
// A done goal stays so the finished card (reason, handoff, new-session
// button) is still there when the session is reopened; only `/session-goal
// clear` removes a row on purpose. Rows of sessions nobody touched for this
// long are dropped at the next start, which keeps the store small without
// ever losing a card someone could come back to.
const KEEP_FOR_MS = 90 * 24 * 60 * 60 * 1000

const storeKey = async ($: EngineInterface) =>
  `${STORE_PREFIX}${await $.session.id()}`

const save = async ($: EngineInterface) => {
  const snapshot: Saved = {
    goal: await read($, goal),
    isHintHidden: await read($, isHintHidden),
    hasSuggested: await read($, hasSuggested),
    suggestTries: await read($, suggestTries),
    suggestion: await read($, suggestion),
    updatedAt: await $.clock.now(),
  }

  try {
    await $.store.set(await storeKey($), snapshot)
  } catch (error) {
    $.ui.toast(`session-goal: 목표를 저장하지 못했습니다. ${String(error)}`)
  }
}

const changeGoal = async (
  $: EngineInterface,
  fn: (current: Goal | null) => Goal | null,
) => {
  await update($, goal, fn)
  await save($)
}

const forgetGoal = async ($: EngineInterface) => {
  await update($, goal, () => null)
  await update($, suggestion, () => null)

  try {
    await $.store.delete(await storeKey($))
  } catch (error) {
    $.ui.toast(`session-goal: 저장된 목표를 지우지 못했습니다. ${String(error)}`)
  }
}

const hideHint = async ($: EngineInterface) => {
  await update($, isHintHidden, () => true)
  await save($)
}

const countSuggestTry = async ($: EngineInterface) => {
  await update($, suggestTries, n => n + 1)
  await save($)
}

const isSaved = (value: unknown): value is Saved =>
  typeof value === 'object' &&
  value !== null &&
  'goal' in value &&
  'isHintHidden' in value &&
  'hasSuggested' in value

const restore = async ($: EngineInterface) => {
  const saved = await $.store.get(await storeKey($))

  if (isSaved(saved)) {
    await update($, goal, () => saved.goal)
    await update($, isHintHidden, () => saved.isHintHidden)
    // Before 0.9.0 the one try was marked before the model answered, so a
    // NONE left the session with no suggestion for good: such a row tries again.
    const isOld = saved.suggestTries === undefined
    await update($, hasSuggested, () => (isOld ? false : saved.hasSuggested))
    await update($, suggestTries, () => saved.suggestTries ?? 0)
    await update($, suggestion, () =>
      saved.goal === null ? (saved.suggestion ?? null) : null,
    )
  }

  const own = await storeKey($)
  const now = await $.clock.now()

  for (const key of await $.store.keys()) {
    if (!key.startsWith(STORE_PREFIX) || key === own) {
      continue
    }

    const other = await $.store.get(key)
    // A row without a stamp predates 0.5.0; it is stamped by its own
    // session's next save and judged from then on.
    const isStale =
      isSaved(other) &&
      typeof other.updatedAt === 'number' &&
      now - other.updatedAt > KEEP_FOR_MS

    if (isStale || !isSaved(other)) {
      await $.store.delete(key)
    }
  }
}

// The sidebar shows only the first ~20 characters of a title, so Claude
// writes a short label instead of the goal sentence cut at a fixed length.
const TITLE_RULES = [
  '제목 규칙: 접두어 뒤는 18자 이내의 명사구로 쓰세요. 사이드바는 앞 20자 정도만 보여 줍니다.',
  '- 다른 세션과 구별되는 말(티켓 번호, 대상·서비스 이름, 핵심 동작)을 맨 앞에 두세요.',
  '- 완료 조건, 배경 설명, "~에서", "~하도록", 문장 어미는 빼세요.',
  '- 예: "PL-33567 팝업 vs 애드링크 판정", "홈코 오픈 알림 푸시 문구", "HT Home Life 폰트 적용".',
].join('\n')

const judgePrompt = (target: Goal) =>
  [
    '[session-goal 평가] 이 메시지는 자동 평가입니다. 작업을 이어 가지 말고 판정만 하세요.',
    `세션 목표: ${target.text}`,
    '지금까지의 대화에서 목표가 끝났다는 근거가 있는지 엄격하게 판정하세요.',
    '근거가 대화에 없거나, 일부가 남았거나, 검증되지 않았으면 NOT_MET입니다.',
    target.isRejected
      ? '사용자가 이전의 달성 판정을 거부했습니다. 그 이후의 새 근거가 있을 때만 MET입니다.'
      : '',
    '대화의 작업이 이 목표에서 분명히 벗어나 다른 목표로 옮겨 갔다면 목표 변경을 제안할 수 있습니다.',
    '범위를 조금 넓히거나 세부 단계를 진행하는 정도는 변경이 아닙니다.',
    target.keptAgainst
      ? `사용자는 "${target.keptAgainst}"(으)로 바꾸자는 제안을 거절하고 기존 목표를 유지했습니다. 그 뒤로 방향이 또 바뀐 근거가 있을 때만 제안하세요.`
      : '',
    '첫 줄에 다음 셋 중 하나만 쓰세요.',
    '`MET: <한 문장 근거>`',
    '`NOT_MET: <한 문장 근거>`',
    '`CHANGE: <새 목표와 완료 조건을 담은 한 문장>` (둘째 줄에 `REASON: <한 문장 근거>`)',
  ]
    .filter(Boolean)
    .join('\n')

export type Verdict =
  | { kind: 'met'; reason: string }
  | { kind: 'change'; text: string; reason: string }
  | { kind: 'none' }

export const parseVerdict = (reply: string): Verdict => {
  const [line = '', second = ''] = reply.trim().split('\n')
  const met = /^MET\s*:\s*(.+)$/.exec(line)?.[1]?.trim()

  if (met) {
    return { kind: 'met', reason: met }
  }

  const change = /^CHANGE\s*:\s*(.+)$/.exec(line)?.[1]?.trim()

  if (change) {
    const reason = /^REASON\s*:\s*(.+)$/.exec(second.trim())?.[1]?.trim()

    return { kind: 'change', text: change, reason: reason ?? '' }
  }

  return { kind: 'none' }
}

const judge = async ($: EngineInterface, target: Goal) => {
  const reply = await $.model.fork({ prompt: judgePrompt(target) })

  if (!reply.isAnswered) {
    return
  }

  const verdict = parseVerdict(reply.text)
  const isSameActive = (current: Goal | null): current is Goal =>
    current?.text === target.text && current.status === 'active'

  if (verdict.kind === 'met') {
    await changeGoal($, current =>
      isSameActive(current)
        ? { ...current, status: 'met' as const, reason: verdict.reason, proposal: undefined }
        : current,
    )
  }

  if (verdict.kind === 'change' && verdict.text !== target.text) {
    await changeGoal($, current =>
      isSameActive(current)
        ? { ...current, proposal: { text: verdict.text, reason: verdict.reason } }
        : current,
    )
  }
}

const suggestPrompt = [
  '[session-goal 추정] 이 메시지는 자동 추정입니다. 작업을 이어 가지 말고 답만 하세요.',
  '지금까지의 대화에서 사용자가 이 세션에서 이루려는 목표를 추정하세요.',
  '목표가 분명하면 첫 줄에 `GOAL: <목표와 완료 조건을 담은 한 문장>`만 쓰세요.',
  '대화가 짧거나 단순 질문이라 목표를 알 수 없으면 `NONE`만 쓰세요.',
].join('\n')

export const parseSuggestedGoal = (reply: string) => {
  const line = reply.trim().split('\n')[0] ?? ''
  const match = /^GOAL\s*:\s*(.+)$/.exec(line)

  return match?.[1]?.trim() ?? null
}

const suggest = async ($: EngineInterface) => {
  try {
    await inferGoal($)
  } finally {
    await update($, isSuggesting, () => false)
  }
}

const inferGoal = async ($: EngineInterface) => {
  const reply = await $.model.fork({ prompt: suggestPrompt })

  if (!reply.isAnswered) {
    return
  }

  const text = parseSuggestedGoal(reply.text)

  if (text === null || (await read($, goal)) !== null) {
    return
  }

  await update($, suggestion, () => text)
  await update($, hasSuggested, () => true)
  await save($)
}

const askClaude = ($: EngineInterface, text: string) => {
  // A command.run hook may not submit a prompt: the host would deadlock on it.
  void $.clock.after(0, () => {
    void $.prompt.submit({ text }).catch((error: unknown) => {
      $.ui.toast(`session-goal: Claude에게 요청을 보내지 못했습니다. ${String(error)}`)
    })
  })
}

const SET_TITLE_TOOL = 'mcp__ccd_session_mgmt__set_session_title'
const GOAL_PREFIX = '목표: '
// A little over the 18 the rules ask for, so a near miss is kept as written.
const MAX_TITLE_LENGTH = 24

const titlePrompt = (text: string) =>
  [
    '아래 세션 목표로 사이드바 제목을 지으세요. 제목만 한 줄로 쓰고, 접두어·따옴표·설명은 붙이지 마세요.',
    TITLE_RULES,
    `세션 목표: ${text}`,
  ].join('\n')

export const parseTitle = (reply: string) => {
  const title = (reply.trim().split('\n')[0] ?? '')
    .trim()
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .replace(/^목표\s*:\s*/, '')
    .trim()

  return title === '' || title.length > MAX_TITLE_LENGTH ? null : title
}

// A side completion writes the short title; null when it gives none usable.
const makeTitle = async ($: EngineInterface, text: string) => {
  try {
    const reply = await $.model.complete({
      model: 'haiku',
      prompt: titlePrompt(text),
      maxTokens: 100,
    })

    return reply.isAnswered ? parseTitle(reply.text) : null
  } catch {
    return null
  }
}

const MAX_SHORT_TITLE = 18
const RENAME_TRIES = 3
const RENAME_RETRY_MS = 1500

// Used when the side completion gives no title: the goal's own opening words,
// cut to what the sidebar shows, so setting a goal never needs a chat turn.
export const shortTitle = (text: string) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  const first = flat.split(/[.。!?]\s/)[0] ?? flat

  return first.length <= MAX_SHORT_TITLE
    ? first
    : `${first.slice(0, MAX_SHORT_TITLE).trimEnd()}…`
}

// Calls the app's rename tool itself, so no conversation turn is spent.
// Resolves null once renamed, else why the last try failed.
const renameTo = async ($: EngineInterface, title: string) => {
  let reason = ''

  for (let n = 0; n < RENAME_TRIES; n += 1) {
    if (n > 0) {
      await $.clock.sleep(RENAME_RETRY_MS)
    }

    try {
      const result = await $.tool.call({
        tool: SET_TITLE_TOOL,
        session_id: 'self',
        title,
      })

      if (result.deny === undefined && result.isError !== true) {
        return null
      }

      reason = result.deny ?? (result.text || 'error')
    } catch (error) {
      reason = String(error)
    }
  }

  return reason
}

// Renames the session to the goal's short title, without a chat turn.
const renameSession = async ($: EngineInterface, text: string) => {
  const title = (await makeTitle($, text)) ?? shortTitle(text)
  const failure = await renameTo($, `${GOAL_PREFIX}${title}`)

  return failure === null ? { title } : { title: null, failure }
}

const setGoal = async ($: EngineInterface, text: string) => {
  await changeGoal($, () => ({ text, status: 'active' }))
  await update($, suggestion, () => null)
  // A command.run hook must not wait on the model; rename once it returns.
  void $.clock.after(0, async () => {
    const renamed = await renameSession($, text)

    if (renamed.title === null) {
      // No chat turn for a title: the session keeps its name and says why.
      $.ui.toast(`session-goal: 세션 제목을 바꾸지 못했습니다. ${renamed.failure}`)

      return
    }

    const { title } = renamed

    // Kept for the "[완료]" title, since the plugin cannot read the current one.
    await changeGoal($, current =>
      current?.text === text ? { ...current, title } : current,
    )
  })
}

const NEW_SESSION_URL = 'claude://code/new?source=desktop_action'
// Long deep links can be cut by the OS; keep the prefilled prompt short enough.
const MAX_HANDOFF_LENGTH = 4000

const HANDOFF_BLOCK = /```handoff[^\n]*\n([\s\S]*?)\n```/

export const parseHandoff = (text: string) => {
  const body = HANDOFF_BLOCK.exec(text)?.[1]?.trim()

  return body ? body.slice(0, MAX_HANDOFF_LENGTH) : null
}

export const newSessionUrl = (handoff?: string) =>
  handoff
    ? `${NEW_SESSION_URL}&q=${encodeURIComponent(handoff)}`
    : NEW_SESSION_URL

// True once the new session's window is open.
const openNewSession = async ($: EngineInterface, handoff?: string) => {
  const { exitCode } = await $.process.run(['open', newSessionUrl(handoff)])

  if (exitCode !== 0) {
    $.ui.toast('session-goal: 새 세션 화면을 열지 못했습니다. 사이드바에서 시작해 주세요.')
  }

  return exitCode === 0
}

const ARCHIVE_TOOL = 'mcp__ccd_session_mgmt__archive_session'
// A turn.complete hook runs before the app counts the session as idle, and the
// app refuses to archive a session that is still working.
export const ARCHIVE_AFTER_TURN_MS = 1500
const MAX_ARCHIVE_ERROR_LENGTH = 300

// The app answers some refusals (working, pinned, open on screen) as a plain
// result that says the session was not archived.
const isArchiveRefusal = (text: string) =>
  /not archived|was not archived|isn't archived|보관하지 않/i.test(text)

/** Why archiving failed, or null once the app archived the session. */
export const archiveFailure = (result: {
  deny?: string
  isError?: boolean
  text?: string
}) => {
  if (result.deny !== undefined) {
    return result.deny
  }

  if (result.isError === true) {
    return result.text ?? '알 수 없는 오류'
  }

  return result.text !== undefined && isArchiveRefusal(result.text) ? result.text : null
}

// Stops the finish here: the card keeps the reason and a retry, a toast says so.
const stopArchive = async ($: EngineInterface, reason: string) => {
  const brief = reason.trim().slice(0, MAX_ARCHIVE_ERROR_LENGTH)

  await changeGoal($, current =>
    current?.status === 'done'
      ? { ...current, isArchiveAfterTurn: false, archiveError: brief }
      : current,
  )
  $.ui.toast(`session-goal: 세션을 보관하지 못해 멈췄습니다. ${brief}`)
}

// The last step of a finish: archiving ends this session's process, so
// everything else (rename, handoff, new session) must be done before it.
const archiveSelf = async ($: EngineInterface) => {
  await changeGoal($, current =>
    current === null
      ? current
      : { ...current, isArchiveAfterTurn: false, archiveError: undefined },
  )

  let failure: string | null

  try {
    failure = archiveFailure(
      await $.tool.call({
        tool: ARCHIVE_TOOL,
        session_id: 'self',
        reason: '세션 목표 완료',
      }),
    )
  } catch (error) {
    failure = String(error)
  }

  if (failure !== null) {
    await stopArchive($, failure)
  }
}

const NOT_OPENED = '새 세션 화면을 열지 못해 보관하지 않았습니다.'

const DONE_PREFIX = '[완료] '

const HANDOFF_RULES = [
  '다음 세션에 넘길 일이 있으면, 새 세션의 첫 메시지로 그대로 쓸 인계 프롬프트를 ```handoff 코드 블록 하나에 쓰세요.',
  '이 대화를 못 본 사람도 이해하게 남은 일·관련 파일·결정 사항·끝난 상태를 담으세요.',
]

const handoffPrompt = (text: string) =>
  [
    '[session-goal 인계] 이 메시지는 자동 요청입니다. 작업을 이어 가지 말고 인계 프롬프트만 쓰세요.',
    `세션 목표가 완료 처리됐습니다: ${text}`,
    ...HANDOFF_RULES,
    '넘길 일이 없으면 `NONE`만 쓰세요.',
  ].join('\n')

/** The handoff from a fork's reply: '' for NONE, null when the reply is neither. */
export const parseForkHandoff = (reply: string) => {
  const handoff = parseHandoff(reply)

  if (handoff !== null) {
    return handoff
  }

  return /^NONE\b/.test(reply.trim()) ? '' : null
}

// A fork reads the whole conversation and answers off the transcript, so the
// handoff needs no chat turn. Null when it gives nothing usable.
const writeHandoff = async ($: EngineInterface, text: string) => {
  try {
    const reply = await $.model.fork({ prompt: handoffPrompt(text), effort: 'low' })

    return reply.isAnswered ? parseForkHandoff(reply.text) : null
  } catch {
    return null
  }
}

const renameDone = async ($: EngineInterface, target: Goal) => {
  const title = target.title ?? (await makeTitle($, target.text))

  return title !== null && (await renameTo($, `${DONE_PREFIX}${title}`)) === null
}

// Asks Claude only for the parts the plugin could not do itself.
const finishPrompt = (text: string, need: { title: boolean; handoff: boolean }) => {
  const steps: string[] = []

  if (need.title) {
    steps.push(
      `${SET_TITLE_TOOL}로 이 세션(session_id "self")의 제목을 "${DONE_PREFIX}<짧은 제목>"으로 바꾸세요.`,
      `지금 제목이 "${GOAL_PREFIX}X"이면 X를 그대로 쓰고, 아니면 아래 규칙으로 새로 지으세요.`,
      TITLE_RULES,
    )
  }

  if (need.handoff) {
    steps.push(
      ...HANDOFF_RULES,
      '넘길 일이 없으면 블록을 쓰지 마세요.',
      '새 세션은 입력창 위 띠가 인계 프롬프트를 채워 엽니다. new_session 액션은 쓰지 마세요.',
    )
  }

  return [
    `세션 목표가 완료 처리됐습니다: ${text}`,
    ...steps,
    '추가 작업은 시작하지 마세요.',
  ].join('\n')
}

const finishGoal = async (
  $: EngineInterface,
  target: Goal,
  isOpenPending = false,
) => {
  await changeGoal($, () => ({
    ...target,
    status: 'done' as const,
    proposal: undefined,
    isOpenPending: false,
    isArchiveAfterTurn: false,
    archiveError: undefined,
  }))
  // A command.run hook must not wait on the model; finish once it returns.
  void $.clock.after(0, async () => {
    const [isRenamed, handoff] = await Promise.all([
      renameDone($, target),
      writeHandoff($, target.text),
    ])
    const isSameDone = (current: Goal | null): current is Goal =>
      current?.text === target.text && current.status === 'done'

    let canArchive = true

    if (handoff !== null) {
      await changeGoal($, current =>
        isSameDone(current) ? { ...current, handoff } : current,
      )

      if (isOpenPending) {
        canArchive = await openNewSession($, handoff || undefined)
      }
    }

    if (!canArchive) {
      await stopArchive($, NOT_OPENED)
    }

    if (isRenamed && handoff !== null) {
      if (canArchive) {
        await archiveSelf($)
      }

      return
    }

    // Claude finishes the rest in a turn; the new session opens and this one
    // is archived when that turn ends (turn.complete).
    await changeGoal($, current =>
      isSameDone(current)
        ? {
            ...current,
            isOpenPending: handoff === null && isOpenPending,
            isArchiveAfterTurn: canArchive,
          }
        : current,
    )

    await update($, skipNextJudgement, () => true)
    askClaude(
      $,
      finishPrompt(target.text, { title: !isRenamed, handoff: handoff === null }),
    )
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // A failed restore must not keep the commands from registering.
    await restore($).catch(() => undefined)
    await $.command.register({
      name: 'session-goal',
      description: '이 세션의 목표를 설정합니다 (clear로 해제)',
      argumentHint: '[목표 | clear]',
    })
    await $.command.register({
      name: 'session-done',
      description: '세션 목표를 완료 처리하고 이 세션을 보관합니다',
    })

    return next(e)
  })

  on('command.run', { command: 'session-goal' }, async ($, e) => {
    const text = e.args.trim()

    if (text === 'clear') {
      await forgetGoal($)

      return { text: '세션 목표를 해제했습니다.' }
    }

    if (text === '') {
      const current = await read($, goal)

      return {
        text: current
          ? `현재 목표: ${current.text}`
          : '사용법: /session-goal <목표와 완료 조건>',
      }
    }

    await setGoal($, text)

    return { text: `세션 목표를 설정했습니다: ${text}` }
  })

  on('command.run', { command: 'session-done' }, async $ => {
    const current = await read($, goal)

    if (current === null) {
      return { text: '설정된 세션 목표가 없습니다.' }
    }

    await finishGoal($, current)

    return { text: `세션 목표를 완료 처리했습니다: ${current.text}` }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId !== undefined) {
      return result
    }

    const finished = await read($, goal)

    if (finished?.status === 'done') {
      let canArchive = finished.isArchiveAfterTurn === true

      if (finished.handoff === undefined) {
        const handoff = parseHandoff(result.text)

        if (handoff !== null || finished.isOpenPending) {
          await changeGoal($, current =>
            current === null
              ? current
              : { ...current, handoff: handoff ?? '', isOpenPending: false },
          )
        }

        if (finished.isOpenPending && !(await openNewSession($, handoff ?? undefined))) {
          if (canArchive) {
            await stopArchive($, NOT_OPENED)
          }

          canArchive = false
        }
      }

      if (canArchive) {
        await changeGoal($, current =>
          current === null ? current : { ...current, isArchiveAfterTurn: false },
        )
        void $.clock.after(ARCHIVE_AFTER_TURN_MS, () => archiveSelf($))
      }
    }

    if (await read($, skipNextJudgement)) {
      await update($, skipNextJudgement, () => false)

      return result
    }

    const current = await read($, goal)

    // While a change proposal waits for the person, judging again would only
    // spend a model call on a band they have not answered yet.
    if (
      e.reason === 'answer' &&
      current?.status === 'active' &&
      current.proposal === undefined
    ) {
      void $.clock.after(0, () => {
        void judge($, current)
      })
    }

    if (
      e.reason === 'answer' &&
      current === null &&
      !(await read($, hasSuggested)) &&
      !(await read($, isHintHidden)) &&
      (await read($, suggestion)) === null &&
      !(await read($, isSuggesting)) &&
      (await read($, suggestTries)) < MAX_SUGGEST_TRIES
    ) {
      // One model call per answered turn without a goal, until a goal is
      // inferred or MAX_SUGGEST_TRIES calls have run. isSuggesting keeps a
      // turn that ends while a call runs from starting a second one.
      await update($, isSuggesting, () => true)
      await countSuggestTry($)
      void $.clock.after(0, () => {
        void suggest($)
      })
    }

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }

    const current = await read($, goal)
    const { Box, Button, Text } = $.ui.resolve(e)

    // One look for every state: a rounded card whose border and badge take
    // the state's colour, the goal as its title, buttons along the bottom.
    const card = (look: {
      key: string
      tone: string
      badge: string
      title: string
      note?: string
      buttons: RenderChildren
    }) => (
      <Box
        key={look.key}
        flexDirection="column"
        borderStyle="round"
        borderColor={look.tone}
        paddingX="md"
        paddingY="xs"
        gap="xs"
        hover={{ borderStyle: 'bold' }}
      >
        <Text color={look.tone} size="footnote" weight="semibold">
          {look.badge}
        </Text>
        <Text size="heading" weight="semibold" wrap="wrap">
          {look.title}
        </Text>
        {look.note ? (
          <Text dimColor size="footnote" wrap="wrap">
            {look.note}
          </Text>
        ) : null}
        <Box gap="sm" flexWrap="wrap">
          {look.buttons}
        </Box>
      </Box>
    )

    if (current === null) {
      if (await read($, isHintHidden)) {
        return next(e)
      }

      const suggested = await read($, suggestion)

      if (suggested !== null) {
        return card({
          key: 'card-suggested',
          tone: 'suggestion',
          badge: '✦ 추정 목표',
          title: suggested,
          note: '대화를 보고 추정한 목표입니다. 다르면 /session-goal <목표>로 직접 설정하세요.',
          buttons: [
            <Button
              key="accept"
              variant="primary"
              label="이 목표로 설정"
              onPress={() => setGoal($, suggested)}
            />,
            <Button
              key="skip"
              variant="secondary"
              label="건너뛰기"
              onPress={async () => {
                await update($, suggestion, () => null)
                await hideHint($)
              }}
            />,
          ],
        })
      }

      return card({
        key: 'card-empty',
        tone: 'subtle',
        badge: '◎ 세션 목표 없음',
        title: '이 세션에서 끝낼 일을 정해 두세요',
        note: '/session-goal <목표와 완료 조건>으로 설정합니다.',
        buttons: [
          <Button
            key="skip"
            variant="secondary"
            label="건너뛰기"
            onPress={() => hideHint($)}
          />,
        ],
      })
    }

    if (current.status === 'done' && current.archiveError !== undefined) {
      return card({
        key: 'card-archive-stopped',
        tone: 'warning',
        badge: '★ 목표 완료 · 세션 보관 중단',
        title: current.text,
        note: `세션을 보관하지 못해 멈췄습니다: ${current.archiveError}`,
        buttons: [
          <Button
            key="archive"
            variant="primary"
            label="다시 보관"
            onPress={() => archiveSelf($)}
          />,
          <Button
            key="new-session"
            variant="secondary"
            label={current.handoff ? '인계해서 새 세션 열기' : '새 세션 열기'}
            onPress={() => openNewSession($, current.handoff || undefined)}
          />,
        ],
      })
    }

    if (current.status === 'done') {
      return card({
        key: 'card-done',
        tone: 'merged',
        badge: '★ 목표 완료',
        title: current.text,
        note: current.handoff
          ? '인계 내용을 채워 새 세션을 엽니다.'
          : undefined,
        buttons: [
          <Button
            key="new-session"
            variant="primary"
            label={current.handoff ? '인계해서 새 세션 열기' : '새 세션 열기'}
            onPress={() => openNewSession($, current.handoff || undefined)}
          />,
        ],
      })
    }

    if (current.status === 'met') {
      return card({
        key: 'card-met',
        tone: 'success',
        badge: '✓ 달성한 것으로 보입니다',
        title: current.text,
        note: current.reason,
        buttons: [
          <Button
            key="finish"
            variant="primary"
            label="완료하고 새 세션으로"
            onPress={() => finishGoal($, current, true)}
          />,
          <Button
            key="finish-only"
            variant="secondary"
            label="완료만"
            onPress={() => finishGoal($, current)}
          />,
          <Button
            key="reject"
            variant="secondary"
            label="아직 아닙니다"
            onPress={() =>
              changeGoal($, () => ({
                text: current.text,
                title: current.title,
                status: 'active' as const,
                isRejected: true,
              }))
            }
          />,
        ],
      })
    }

    if (current.proposal !== undefined) {
      const proposal = current.proposal

      return card({
        key: 'card-proposal',
        tone: 'warning',
        badge: '⇄ 목표 변경 제안',
        title: proposal.text,
        note: [`기존 목표: ${current.text}`, proposal.reason]
          .filter(Boolean)
          .join('\n'),
        buttons: [
          <Button
            key="change-goal"
            variant="primary"
            label="목표 변경"
            onPress={() => setGoal($, proposal.text)}
          />,
          <Button
            key="keep-goal"
            variant="secondary"
            label="기존 목표 유지"
            onPress={() =>
              changeGoal($, latest =>
                latest === null
                  ? latest
                  : { ...latest, proposal: undefined, keptAgainst: proposal.text },
              )
            }
          />,
        ],
      })
    }

    return card({
      key: 'card-active',
      tone: 'claude',
      badge: current.isRejected ? '● 진행 중 · 재판정 대기' : '● 진행 중',
      title: current.text,
      buttons: [
        <Button
          key="done"
          variant="secondary"
          label="완료"
          onPress={() => finishGoal($, current)}
        />,
      ],
    })
  })
}
