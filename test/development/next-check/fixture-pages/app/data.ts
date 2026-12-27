export async function getNotes(tag = 'a') {
  await new Promise((resolve) => setTimeout(resolve, 400))
  return ['one', 'two', 'three'].map((note) => `${tag} ${note}`)
}
