export function method() {
  return this === undefined ? 'no-this' : 'has-this'
}

export function tag(strings) {
  return this === undefined ? 'no-this' : 'has-this'
}
