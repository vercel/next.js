import { otherValue, sum, wasmByteLength } from 'my-wasm-pkg'

export async function GET() {
  return Response.json({ sum, wasmByteLength, otherValue })
}
