const EVENT_CHECK = 'NEXT_EXPERIMENTAL_CHECK'

/** One run of `next experimental-check`: counts only, no paths or content. */
export type EventCheck = {
  /** The check that was named, or `default`. */
  check: string
  pathCount: number
  durationMilliseconds: number
  /** `null` when the run did not look for a browser. */
  browserFound: boolean | null
  errorCount: number
  browserErrorCount: number
  consoleWarningCount: number
  layoutShiftCount: number
  emptyShellCount: number
  lintErrorCount: number
  lintWarningCount: number
}

export function eventCheck(payload: EventCheck): {
  eventName: string
  payload: EventCheck
} {
  return { eventName: EVENT_CHECK, payload }
}
