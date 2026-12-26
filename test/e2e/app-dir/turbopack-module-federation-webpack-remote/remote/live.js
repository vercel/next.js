export default 'live default'
// Webpack's container factory returns an async module for this exposure.
export let value = await Promise.resolve('before')
export function reset() {
  value = 'before'
}
export function update() {
  value = 'after'
}
