// `import.meta` must remain a single shared mutable object across all exports of the module.
export function getMetaA() {
  return import.meta
}
export function getMetaB() {
  return import.meta
}
