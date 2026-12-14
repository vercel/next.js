// Keep these bindings in one fragment so the test isolates merging from splitting.
const local = readLocal.name && readNested.name ? 'direct' : 'invalid'

export function readLocal() {
  return local && eval('local')
}

export function readNested() {
  // prettier-ignore
  return local && (() => (eval)('local'))()
}
