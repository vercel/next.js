export type ReactTimingRecord = {
  id: string
  kind: 'component' | 'await'
  name: string
  environment: string
  outcome?: 'completed' | 'errored' | 'aborted'
  startTime: number
  durationMs: number
}
