// The module with the action is evaluated after the page starts to render.
export default async function Page() {
  const { Lazy } = await import('./lazy')
  return <Lazy />
}
