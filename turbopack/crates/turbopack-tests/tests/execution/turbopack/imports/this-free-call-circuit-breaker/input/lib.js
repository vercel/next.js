export function thisFree(x) {
  return x + 1
}

export function usesThis() {
  return this === undefined ? 'no-this' : 'has-this'
}
