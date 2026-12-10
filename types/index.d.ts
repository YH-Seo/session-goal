export type Goal = {
  text: string
  status: 'active' | 'met' | 'done'
  /** The short sidebar title written when the goal was set, without its prefix. */
  title?: string
  reason?: string
  isRejected?: boolean
  /** Prompt to prefill in the next session; '' when Claude wrote none. */
  handoff?: string
  /** Open the new session as soon as the handoff turn ends. */
  isOpenPending?: boolean
  /** Archive this session once the turn that asked Claude for the rest ends. */
  isArchiveAfterTurn?: boolean
  /** Why archiving this session stopped; the card shows it with a retry. */
  archiveError?: string
  /** A different goal the judgement recommends, waiting for keep or change. */
  proposal?: GoalProposal
  /** The last proposal the person declined by keeping this goal. */
  keptAgainst?: string
}

export type GoalProposal = {
  text: string
  reason: string
}

declare module 'claude-code' {
  interface PluginState {
    'session-goal': {
      goal: Goal | null
      isHintHidden: boolean
      skipNextJudgement: boolean
      /** Goal inferred from the conversation, offered in the band until set or skipped. */
      suggestion: string | null
      /** A goal has been inferred this session; no more inference runs. */
      hasSuggested: boolean
      /** Inference model calls made this session, capped at MAX_SUGGEST_TRIES. */
      suggestTries: number
      /** An inference call is running; a turn ending meanwhile starts none. */
      isSuggesting: boolean
    }
  }
}
