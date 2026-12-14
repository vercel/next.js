import { w2OnlyValue } from './partial-w2-only'

self.onmessage = () => {
  self.postMessage(`nested:${w2OnlyValue}`)
}
