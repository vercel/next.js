'use turbopack: no side effects'

// Default export is Pages Router only
export { default } from '../pages/_error'
export * from '../pages/_error'

export { catchError } from '../client/components/catch-error'
export type { ErrorInfo } from '../client/components/error-boundary'
