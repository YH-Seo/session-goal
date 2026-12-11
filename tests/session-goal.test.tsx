import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  ARCHIVE_AFTER_TURN_MS,
  archiveFailure,
  parseForkHandoff,
  shortTitle,
} from '../hooks/register'

// Two waits between the three rename tries.
const RENAME_WAIT_MS = 3000

const BAND = {
  plugin: 'session-goal',
  component: 'AbovePrompt',
  surface: 'desktop',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const TURN = {
  answer: 'done',
  durationMs: 1,
  isAborted: false,
  turnId: 't1',
  reason: 'answer',
} as const

const setUp = async (
  $: Engine,
  on: On,
  verdict: string,
  {
    withGoal = true,
    stored = {},
    rename,
    handoff,
    replies = [],
    archive = {},
    isOpenFailing = false,
  }: {
    withGoal?: boolean
    stored?: Record<string, unknown>
    /** The side model's title reply, and whether the rename tool refuses. */
    rename?: { reply: string; isDenied?: boolean; isDoneDenied?: boolean }
    /** The fork's reply to the handoff request; the verdict when left out. */
    handoff?: string
    /** Replies to the judge and suggest forks, used in order before `verdict`. */
    replies?: string[]
    /** How the app answers the archive call: refused, or a plain result text. */
    archive?: { deny?: string; text?: string }
    /** `open` of the new-session link exits non-zero. */
    isOpenFailing?: boolean
  } = {},
) => {
  const renames: unknown[] = []
  const prompts: string[] = []

  if (rename) {
    on('model.complete', () => ({
      value: { isAnswered: true, text: rename.reply, usage: USAGE },
    }))
  }

  on('tool.call', (_, e) => {
    if (e.tool === 'mcp__ccd_session_mgmt__archive_session') {
      prompts.push(`archive: ${String((e as { session_id?: unknown }).session_id)}`)

      return archive.deny !== undefined
        ? { deny: archive.deny }
        : { result: {}, text: archive.text ?? 'Archived.' }
    }

    if (!rename) {
      return { deny: 'no rename in this test' }
    }

    renames.push(e)

    const isDone = String((e as { title?: unknown }).title).startsWith('[완료]')

    return rename.isDenied || (isDone && rename.isDoneDenied)
      ? { deny: 'not allowed' }
      : { result: {} }
  })

  const clock = mock.clock(on)
  // The test's own store, so a test can look at what the plugin left in it.
  const store = new Map<string, unknown>(Object.entries(stored))

  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('session.id', () => ({ value: 'sess-1' }))
  let judgements = 0
  let answer = ''

  on('ui.toast', (_, e) => {
    prompts.push(`toast: ${JSON.stringify(e)}`)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    prompts.push(`open: ${e.argv.join(' ')}`)

    return {
      value: {
        exitCode: isOpenFailing ? 1 : 0,
        stdout: '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)

    return { text: e.text }
  })
  on('turn.complete', () => ({ text: answer }))
  const forks: string[] = []

  on('model.fork', (_, e) => {
    forks.push(e.prompt)

    if (e.prompt.startsWith('[session-goal 인계]')) {
      return { value: { isAnswered: true, text: handoff ?? verdict, usage: USAGE } }
    }

    judgements += 1

    return {
      value: { isAnswered: true, text: replies.shift() ?? verdict, usage: USAGE },
    }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  if (withGoal) {
    await $.command.run({
      command: 'session-goal',
      args: '로그인 버그 수정',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 80 },
    })
    await clock.advance(0)
  }

  return {
    store,
    clock,
    prompts,
    renames,
    judgements: () => judgements,
    forks,
    answerWith: (text: string) => {
      answer = text
    },
  }
}

const USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
}

test('setting a goal never sends Claude a message, even when no rename works', async ($, on) => {
  const { clock, prompts, judgements } = await setUp($, on, 'NOT_MET: x')

  await clock.advance(RENAME_WAIT_MS)
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toStartWith('toast: ')
  expect(prompts[0]).toContain('no rename in this test')
  await $.turn.complete(TURN)
  await clock.advance(0)
  expect(judgements()).toBe(1)
})

test('setting a goal renames the session itself, with no turn, and judges the next one', async ($, on) => {
  const { clock, prompts, renames, judgements } = await setUp($, on, 'NOT_MET: x', {
    rename: { reply: '"목표: 로그인 버그 수정"\n설명' },
  })

  expect(renames.length).toBe(1)
  expect(renames[0]).toMatchObject({
    tool: 'mcp__ccd_session_mgmt__set_session_title',
    session_id: 'self',
    title: '목표: 로그인 버그 수정',
  })
  expect(prompts).toEqual([])
  await $.turn.complete(TURN)
  await clock.advance(0)
  expect(judgements()).toBe(1)
})

test('a refused rename is tried again, then only toasts', async ($, on) => {
  const { clock, prompts, renames } = await setUp($, on, 'MET: fixed', {
    rename: { reply: '로그인 버그 수정', isDenied: true },
  })

  await clock.advance(RENAME_WAIT_MS)
  expect(renames.length).toBe(3)
  expect(prompts).toEqual([
    `toast: ${JSON.stringify({ text: 'session-goal: 세션 제목을 바꾸지 못했습니다. not allowed' })}`,
  ])
})

test('a title reply that is empty or too long gives way to the goal\'s own words', async ($, on) => {
  const { prompts, renames } = await setUp($, on, 'MET: fixed', {
    rename: { reply: '이 세션은 로그인 화면에서 발생하는 버그를 고치고 테스트까지 마치는 것이 목표입니다' },
  })

  expect(renames).toEqual([expect.objectContaining({ title: '목표: 로그인 버그 수정' })])
  expect(prompts).toEqual([])
})

test('a short title is the goal\'s first sentence, cut to the sidebar', () => {
  expect(shortTitle('로그인 버그 수정')).toBe('로그인 버그 수정')
  expect(shortTitle('PL-36319 확인할 것 3가지를 조사합니다. 승인하면 끝')).toBe(
    'PL-36319 확인할 것 3가지…',
  )
})

test('a MET verdict offers a new session and starts no work', async ($, on) => {
  const { clock, prompts, judgements, answerWith } = await setUp(
    $,
    on,
    'MET: fixed',
  )

  await $.turn.complete(TURN)
  await clock.advance(0)
  expect(judgements()).toBe(1)
  expect(prompts).toEqual([])

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /달성/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /로그인/ })).not.toBe(undefined)
  await ui.press({ key: 'finish' })
  await clock.advance(0)
  expect(prompts.some(text => text.startsWith('open:'))).toBe(false)
  expect(prompts.some(text => text.includes('[완료]'))).toBe(true)

  answerWith('정리했습니다.\n\n```handoff\n남은 일: 배포 확인\n```\n')
  await $.turn.complete({ ...TURN, turnId: 't3' })
  await clock.advance(0)
  expect(prompts).toContain(
    `open: open claude://code/new?source=desktop_action&q=${encodeURIComponent('남은 일: 배포 확인')}`,
  )
  await ui.unmount()
})

test('a NOT_MET verdict keeps the goal active', async ($, on) => {
  const { clock } = await setUp($, on, 'NOT_MET: tests remain')

  await $.turn.complete(TURN)
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /진행 중/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /로그인/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /달성/ })).toBe(undefined)
  await ui.unmount()
})

test('a built-in goal name is not registered', async ($, on) => {
  const names: string[] = []

  on('command.register', (_, e) => {
    names.push(e.name)

    return { value: { command: e.name } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(names.includes('goal')).toBe(false)
  expect(names).toEqual(['session-goal', 'session-done'])
})

test('without a handoff block the new session opens empty', async ($, on) => {
  const { clock, prompts } = await setUp($, on, 'MET: fixed')

  await $.command.run({
    command: 'session-done',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  await clock.advance(0)
  await $.turn.complete(TURN)
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'new-session' })
  expect(prompts).toContain('open: open claude://code/new?source=desktop_action')
  await ui.unmount()
})

test('without a goal the first answered turn suggests one from the chat', async ($, on) => {
  const { clock, prompts, judgements } = await setUp($, on, 'GOAL: 결제 오류 수정', {
    withGoal: false,
  })

  await $.turn.complete(TURN)
  await clock.advance(0)
  expect(judgements()).toBe(1)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /추정 목표/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /결제 오류/ })).not.toBe(undefined)
  await ui.press({ key: 'accept' })
  await clock.advance(0)
  // Setting the suggested goal leaves nothing in the chat.
  expect(prompts).toEqual([])
  expect(await ui.find({ type: 'Text', text: /추정 목표/ })).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /진행 중/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /결제 오류/ })).not.toBe(undefined)
  await ui.unmount()
})

test('the suggestion runs once per session and skipping hides the hint', async ($, on) => {
  // Stands for the engine's own band once the mod draws nothing.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })

  const { clock, judgements } = await setUp($, on, 'GOAL: 결제 오류 수정', {
    withGoal: false,
  })

  await $.turn.complete(TURN)
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(0)
  expect(judgements()).toBe(1)

  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'skip' })
  expect(await ui.find({ type: 'Text', text: /추정 목표/ })).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /세션 목표 없음/ })).toBe(undefined)
  expect((await ui.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  await $.turn.complete({ ...TURN, turnId: 't3' })
  await clock.advance(0)
  expect(judgements()).toBe(1)
  await ui.unmount()
})

test('a NONE reply keeps the plain hint', async ($, on) => {
  const { clock, judgements } = await setUp($, on, 'NONE', { withGoal: false })

  await $.turn.complete(TURN)
  await clock.advance(0)
  expect(judgements()).toBe(1)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /추정 목표/ })).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /세션 목표 없음/ })).not.toBe(undefined)
  await ui.unmount()
})

test('a NONE reply tries again on the next answered turn', async ($, on) => {
  const { clock, judgements, store } = await setUp($, on, 'GOAL: 결제 오류 수정', {
    withGoal: false,
    replies: ['NONE'],
  })

  await $.turn.complete(TURN)
  await clock.advance(0)
  expect(judgements()).toBe(1)
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(0)
  expect(judgements()).toBe(2)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /추정 목표/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /결제 오류/ })).not.toBe(undefined)
  await ui.unmount()

  // Found: no more tries after this.
  await $.turn.complete({ ...TURN, turnId: 't3' })
  await clock.advance(0)
  expect(judgements()).toBe(2)
  expect(store.get('session:sess-1')).toMatchObject({
    hasSuggested: true,
    suggestion: '결제 오류 수정',
  })
})

test('the suggestion gives up after three NONE replies', async ($, on) => {
  const { clock, judgements } = await setUp($, on, 'NONE', { withGoal: false })

  for (const turnId of ['t1', 't2', 't3', 't4', 't5']) {
    await $.turn.complete({ ...TURN, turnId })
    await clock.advance(0)
  }

  expect(judgements()).toBe(3)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /세션 목표 없음/ })).not.toBe(undefined)
  await ui.unmount()
})

test('a suggestion not yet answered comes back after an app restart', async ($, on) => {
  const { clock, judgements } = await setUp($, on, 'GOAL: 다른 목표', {
    withGoal: false,
    stored: {
      'session:sess-1': {
        goal: null,
        isHintHidden: false,
        hasSuggested: true,
        suggestTries: 1,
        suggestion: '결제 오류 수정',
      },
    },
  })

  await $.turn.complete(TURN)
  await clock.advance(0)
  expect(judgements()).toBe(0)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /결제 오류/ })).not.toBe(undefined)
  await ui.unmount()
})

test('a row from before 0.9.0 that suggested nothing suggests again', async ($, on) => {
  const { clock, judgements } = await setUp($, on, 'GOAL: 결제 오류 수정', {
    withGoal: false,
    stored: {
      'session:sess-1': { goal: null, isHintHidden: false, hasSuggested: true },
    },
  })

  await $.turn.complete(TURN)
  await clock.advance(0)
  expect(judgements()).toBe(1)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /결제 오류/ })).not.toBe(undefined)
  await ui.unmount()
})

test('a goal set before an app restart comes back and no goal is suggested', async ($, on) => {
  const { clock, judgements } = await setUp($, on, 'GOAL: 결제 오류 수정', {
    withGoal: false,
    stored: {
      'session:sess-1': {
        goal: { text: '로그인 버그 수정', status: 'active' },
        isHintHidden: false,
        hasSuggested: false,
      },
    },
  })

  await $.turn.complete(TURN)
  await clock.advance(0)
  // The one model call judges the restored goal; it does not suggest a new one.
  expect(judgements()).toBe(1)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /추정 목표/ })).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /진행 중/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /로그인 버그/ })).not.toBe(undefined)
  await ui.unmount()
})

test('setting a goal saves it for the next start of the session', async ($, on) => {
  const { clock } = await setUp($, on, 'NOT_MET: no')

  await clock.advance(0)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /진행 중/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /로그인 버그/ })).not.toBe(undefined)
  await ui.unmount()
})

test('finishing only marks the goal done and opens no session', async ($, on) => {
  const { clock, prompts, answerWith } = await setUp($, on, 'MET: fixed')

  await $.turn.complete(TURN)
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'finish-only' })
  await clock.advance(0)
  expect(prompts.some(text => text.includes('[완료]'))).toBe(true)

  answerWith('정리했습니다.\n\n```handoff\n남은 일: 배포 확인\n```\n')
  await $.turn.complete({ ...TURN, turnId: 't3' })
  await clock.advance(0)
  expect(prompts.some(text => text.startsWith('open:'))).toBe(false)
  expect(await ui.find({ type: 'Text', text: /목표 완료/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /로그인/ })).not.toBe(undefined)
  expect(await ui.find({ key: 'new-session' })).not.toBe(undefined)
  await ui.unmount()
})

const CHANGE = 'CHANGE: 결제 오류 수정\nREASON: 대화가 결제 쪽으로 옮겨 갔습니다.'

test('a CHANGE verdict offers to keep or change the goal, and change sets it', async ($, on) => {
  const { clock, prompts } = await setUp($, on, CHANGE)

  await $.turn.complete(TURN)
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /목표 변경 제안/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /결제 오류 수정/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /기존 목표: 로그인/ })).not.toBe(undefined)
  expect(await ui.find({ key: 'keep-goal' })).not.toBe(undefined)
  await ui.press({ key: 'change-goal' })
  await clock.advance(0)
  expect(prompts).toEqual([])
  expect(await ui.find({ type: 'Text', text: /결제 오류 수정/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /목표 변경 제안/ })).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /진행 중/ })).not.toBe(undefined)
  await ui.unmount()
})

test('keeping the goal hides the proposal and tells the next judgement', async ($, on) => {
  const { clock, judgements, forks } = await setUp($, on, CHANGE)

  await $.turn.complete(TURN)
  await clock.advance(0)
  // A waiting proposal is not judged again.
  await $.turn.complete({ ...TURN, turnId: 't3' })
  await clock.advance(0)
  expect(judgements()).toBe(1)

  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'keep-goal' })
  expect(await ui.find({ type: 'Text', text: /목표 변경 제안/ })).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /로그인 버그/ })).not.toBe(undefined)

  await $.turn.complete({ ...TURN, turnId: 't4' })
  await clock.advance(0)
  expect(judgements()).toBe(2)
  expect(forks.at(-1)).toContain('제안을 거절하고 기존 목표를 유지')
  await ui.unmount()
})

const DAY_MS = 24 * 60 * 60 * 1000

test('a finished goal survives an app restart with its card', async ($, on) => {
  await setUp($, on, 'NOT_MET: no', {
    withGoal: false,
    stored: {
      'session:sess-1': {
        goal: { text: '로그인 버그 수정', status: 'done', handoff: '남은 일: 배포 확인' },
        isHintHidden: false,
        hasSuggested: true,
        updatedAt: 0,
      },
    },
  })

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /목표 완료/ })).not.toBe(undefined)
  expect(await ui.find({ key: 'new-session' })).not.toBe(undefined)
  await ui.unmount()
})

test('clearing the goal removes its stored row', async ($, on) => {
  const { store } = await setUp($, on, 'NOT_MET: no')

  expect(store.has('session:sess-1')).toBe(true)
  await $.command.run({
    command: 'session-goal',
    args: 'clear',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(store.has('session:sess-1')).toBe(false)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /세션 목표 없음/ })).not.toBe(undefined)
  await ui.unmount()
})

test('a start drops rows of sessions untouched for 90 days and keeps the rest', async ($, on) => {
  const { clock, store } = await setUp($, on, 'NOT_MET: no', {
    withGoal: false,
    stored: {
      'session:old': {
        goal: { text: '옛 목표', status: 'done' },
        isHintHidden: false,
        hasSuggested: true,
        updatedAt: 0,
      },
      'session:recent': {
        goal: { text: '최근 목표', status: 'active' },
        isHintHidden: false,
        hasSuggested: true,
        updatedAt: 0,
      },
      'session:unstamped': {
        goal: { text: '0.4.0 목표', status: 'active' },
        isHintHidden: false,
        hasSuggested: true,
      },
      'session:broken': 'not a row',
    },
  })

  await clock.advance(91 * DAY_MS)
  store.set('session:recent', {
    goal: { text: '최근 목표', status: 'active' },
    isHintHidden: false,
    hasSuggested: true,
    updatedAt: clock.now(),
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const keys = [...store.keys()]

  expect(keys).not.toContain('session:old')
  expect(keys).not.toContain('session:broken')
  expect(keys).toContain('session:recent')
  expect(keys).toContain('session:unstamped')
})

const DONE = {
  command: 'session-done',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const

const HANDOFF = '```handoff\n남은 일: 배포 확인\n```'
const HANDOFF_URL = `open: open claude://code/new?source=desktop_action&q=${encodeURIComponent('남은 일: 배포 확인')}`

test('a fork reply gives the handoff block, an empty one for NONE, else nothing', () => {
  expect(parseForkHandoff(`정리:\n${HANDOFF}`)).toBe('남은 일: 배포 확인')
  expect(parseForkHandoff('NONE')).toBe('')
  expect(parseForkHandoff('남은 일은 배포 확인입니다.')).toBe(null)
})

test('/session-done renames and writes the handoff with no chat turn', async ($, on) => {
  const { clock, prompts, renames, forks } = await setUp($, on, 'NOT_MET: x', {
    rename: { reply: '로그인 버그 수정' },
    handoff: HANDOFF,
  })

  await $.command.run(DONE)
  await clock.advance(0)
  expect(renames.at(-1)).toMatchObject({ title: '[완료] 로그인 버그 수정' })
  expect(forks.at(-1)).toContain('[session-goal 인계]')
  // Finishing only archives the session once the title and handoff are in.
  expect(prompts).toEqual(['archive: self'])

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /목표 완료/ })).not.toBe(undefined)
  await ui.press({ key: 'new-session' })
  expect(prompts).toContain(HANDOFF_URL)
  await ui.unmount()
})

test('finishing for a new session opens it as soon as the fork answers', async ($, on) => {
  const { clock, prompts } = await setUp($, on, 'MET: fixed', {
    rename: { reply: '로그인 버그 수정' },
    handoff: HANDOFF,
  })

  await $.turn.complete(TURN)
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'finish' })
  await clock.advance(0)
  // The new session opens first: archiving ends this one.
  expect(prompts).toEqual([HANDOFF_URL, 'archive: self'])
  // A later turn does not open a second one or archive again.
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(ARCHIVE_AFTER_TURN_MS)
  expect(prompts).toEqual([HANDOFF_URL, 'archive: self'])
  await ui.unmount()
})

test('a NONE handoff opens the new session empty', async ($, on) => {
  const { clock, prompts } = await setUp($, on, 'MET: fixed', {
    rename: { reply: '로그인 버그 수정' },
    handoff: 'NONE',
  })

  await $.turn.complete(TURN)
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'finish' })
  await clock.advance(0)
  expect(prompts).toEqual([
    'open: open claude://code/new?source=desktop_action',
    'archive: self',
  ])
  await ui.unmount()
})

test('an unusable handoff asks Claude for the handoff only', async ($, on) => {
  const { clock, prompts, renames, answerWith } = await setUp($, on, 'MET: fixed', {
    rename: { reply: '로그인 버그 수정' },
    handoff: '잘 모르겠습니다.',
  })

  await $.turn.complete(TURN)
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'finish' })
  await clock.advance(0)
  expect(renames.at(-1)).toMatchObject({ title: '[완료] 로그인 버그 수정' })
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('```handoff')
  expect(prompts[0]).not.toContain('set_session_title')

  answerWith(`정리했습니다.\n\n${HANDOFF}\n`)
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(0)
  expect(prompts).toContain(HANDOFF_URL)
  // Archived only once the app has had time to see the turn end.
  expect(prompts).not.toContain('archive: self')
  await clock.advance(ARCHIVE_AFTER_TURN_MS)
  expect(prompts.slice(-2)).toEqual([HANDOFF_URL, 'archive: self'])
  await ui.unmount()
})

test('a refused done rename asks Claude for the title only', async ($, on) => {
  const { clock, prompts } = await setUp($, on, 'NOT_MET: x', {
    rename: { reply: '로그인 버그 수정', isDoneDenied: true },
    handoff: HANDOFF,
  })

  await $.command.run(DONE)
  await clock.advance(RENAME_WAIT_MS)
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('[완료]')
  expect(prompts[0]).not.toContain('```handoff')
})

test('a refused archive stops, says why and offers a retry', async ($, on) => {
  const { clock, prompts } = await setUp($, on, 'NOT_MET: x', {
    rename: { reply: '로그인 버그 수정' },
    handoff: HANDOFF,
    archive: { deny: 'Session is pinned.' },
  })

  await $.command.run(DONE)
  await clock.advance(0)
  expect(prompts.filter(text => text === 'archive: self').length).toBe(1)
  expect(prompts.some(text => text.startsWith('toast:') && text.includes('Session is pinned.'))).toBe(true)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /세션 보관 중단/ })).not.toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /Session is pinned/ })).not.toBe(undefined)
  await ui.press({ key: 'archive' })
  expect(prompts.filter(text => text === 'archive: self').length).toBe(2)
  await ui.unmount()
})

test('an archive answered as not archived counts as a failure', async ($, on) => {
  const { clock } = await setUp($, on, 'NOT_MET: x', {
    rename: { reply: '로그인 버그 수정' },
    handoff: HANDOFF,
    archive: { text: 'Session is still working, so it was not archived.' },
  })

  await $.command.run(DONE)
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /세션 보관 중단/ })).not.toBe(undefined)
  await ui.unmount()
})

test('a new session that fails to open keeps this one unarchived', async ($, on) => {
  const { clock, prompts } = await setUp($, on, 'MET: fixed', {
    rename: { reply: '로그인 버그 수정' },
    handoff: HANDOFF,
    isOpenFailing: true,
  })

  await $.turn.complete(TURN)
  await clock.advance(0)

  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'finish' })
  await clock.advance(ARCHIVE_AFTER_TURN_MS)
  expect(prompts).not.toContain('archive: self')
  expect(await ui.find({ type: 'Text', text: /세션 보관 중단/ })).not.toBe(undefined)
  await ui.unmount()
})

test('an archive failure is read from a deny, an error or a refusal text', () => {
  expect(archiveFailure({ deny: 'no' })).toBe('no')
  expect(archiveFailure({ isError: true, text: 'Session x not found.' })).toBe('Session x not found.')
  expect(archiveFailure({ text: 'Session is pinned and was not archived.' })).not.toBe(null)
  expect(archiveFailure({ text: 'Archived.' })).toBe(null)
})
