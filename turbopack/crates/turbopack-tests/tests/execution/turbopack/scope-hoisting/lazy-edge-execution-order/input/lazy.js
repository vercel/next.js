export function lazy() {
  return require('./group.js')
}

export function loadLazyOnly() {
  return require('./lazy-only.js')
}
