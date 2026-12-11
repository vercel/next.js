export const value = 42

export function read() {
  return this.value
}

export const readExpr = function () {
  return this.value
}

export function readArrow() {
  return (() => this.value)()
}

export function readDefaultParam(x = this.value) {
  return x
}

export function readTag(strings) {
  return `${strings[0]}:${this.value}`
}

function renamedImpl() {
  return this.value
}
export { renamedImpl as readRenamed }

export function getThis() {
  return this
}

export default function () {
  return this.value
}
