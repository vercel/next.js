export function method() {
  return this === undefined ? 'no-this' : 'has-this'
}

export function tag() {
  return this === undefined ? 'no-this' : 'has-this'
}

export const unused = 'unused'
