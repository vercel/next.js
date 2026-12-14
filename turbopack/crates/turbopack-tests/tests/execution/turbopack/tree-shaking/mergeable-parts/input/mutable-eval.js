export let count = 0

export function readCount() {
  return count
}

export function setCountWithEval(next) {
  count = next
  return eval('next')
}
