// A cached function without arguments, so its cache key is always the same.
export async function getTeams() {
  'use cache'

  await new Promise((resolve) => setTimeout(resolve, 200))

  return ['Ashby', 'Brook', 'Calder']
}
