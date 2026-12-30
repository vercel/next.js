export const instant = true

export default async function Page() {
  const { loadClient } = await import('./load-client')
  const { Client } = await loadClient()
  return (
    <main>
      <h1>Nested async client import</h1>
      <Client />
    </main>
  )
}
