import { execFileSync } from 'node:child_process'

export const dynamic = 'force-dynamic'

export function GET() {
  const envLength = (process.env.__NEXT_PRIVATE_STANDALONE_CONFIG || '').length
  try {
    const output = execFileSync(process.execPath, [
      '-e',
      'process.stdout.write("spawned")',
    ]).toString()
    return Response.json({ ok: true, envLength, output })
  } catch (err) {
    return Response.json(
      { ok: false, envLength, code: err.code },
      { status: 500 }
    )
  }
}
