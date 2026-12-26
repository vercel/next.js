declare const __turbopack_chunks__: (path: string) => string[]

export function GET() {
  try {
    return Response.json({ paths: __turbopack_chunks__('./missing.js') })
  } catch {
    return Response.json({ paths: [], caught: true })
  }
}
