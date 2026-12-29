export function read() {
  return 'simple-v1'
}

if (import.meta.turbopackHot) {
  import.meta.turbopackHot.accept()
}
