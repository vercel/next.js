export let value = 0

export function set(next) {
  value = next
}

export function read() {
  return value
}
