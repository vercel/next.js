import { HTTPAccessErrorFallback } from '../http-access-fallback/error-fallback'

export default function NotFound() {
  return (
    <HTTPAccessErrorFallback
      status={404}
      message={'This page wasn\u2019t found.'}
    />
  )
}
