import { HTTPAccessErrorFallback } from '../http-access-fallback/error-fallback'

export default function Forbidden() {
  return (
    <HTTPAccessErrorFallback
      status={403}
      message={'This page can\u2019t be accessed.'}
    />
  )
}
