export function read() {
  return 'local-v1'
}

export { value } from './self-accepted-source'

if (import.meta.turbopackHot) {
  import.meta.turbopackHot.accept()
}
