import { sum } from 'my-esm-wasm-pkg/node'

export async function GET() {
  return Response.json({ sum })
}
