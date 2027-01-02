/*#__NO_SIDE_EFFECTS__*/ export function factory() {
  return () => console.log('outer invocation')
}

export function unannotated() {
  console.log('unannotated invocation')
}
