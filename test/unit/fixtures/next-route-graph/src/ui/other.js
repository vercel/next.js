export function loadItem() {
  return 'unrelated'
}

export function otherItem() {
  return loadItem()
}
