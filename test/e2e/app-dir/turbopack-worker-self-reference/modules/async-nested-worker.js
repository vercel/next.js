import { asyncOnlyValue } from './async-only'

self.onmessage = (event) => {
  self.postMessage(`nested:${asyncOnlyValue}:${event.data}`)
}
