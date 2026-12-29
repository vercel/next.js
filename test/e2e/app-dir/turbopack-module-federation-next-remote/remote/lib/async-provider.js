export let message = await Promise.resolve('before')

export function changeMessage() {
  message = 'after'
}
