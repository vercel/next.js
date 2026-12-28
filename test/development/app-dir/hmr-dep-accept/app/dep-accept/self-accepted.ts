export { value } from './dep'

export function read() {
  return 'local-v1'
}

if (import.meta.turbopackHot) {
  import.meta.turbopackHot.accept()
} else if (import.meta.webpackHot) {
  import.meta.webpackHot.accept()
}
