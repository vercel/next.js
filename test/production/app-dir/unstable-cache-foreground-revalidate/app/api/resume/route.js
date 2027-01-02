export async function POST() {
  globalThis.resumeRender()
  return new Response(null, { status: 204 })
}
