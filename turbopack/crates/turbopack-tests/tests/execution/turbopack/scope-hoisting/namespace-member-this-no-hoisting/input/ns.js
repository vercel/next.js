export function method() {
  return this === undefined ? 'no-this' : 'has-this'
}

export function tag(strings, ...values) {
  return this === undefined
    ? 'no-this'
    : `has-this:${strings.join('|')}:${values.join('|')}`
}
