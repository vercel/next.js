import { init } from '@sentry/nextjs'

export function start() {
  init({ dsn: '', tracesSampleRate: 0 })
}
