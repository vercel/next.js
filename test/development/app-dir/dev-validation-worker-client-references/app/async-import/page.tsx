export const instant = true

export default async function Page() {
  const { Client } = await import('./client')
  return (
    <main>
      <h1>Async client import</h1>
      <Client />
    </main>
  )
}
