import { readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

export async function GET(request, context) {
  const { kind } = await context.params
  const override = new URL(request.url).searchParams.has('override')

  switch (kind) {
    case 'read': {
      const filename =
        (override ? process.env.TRACING_READ_PATH : undefined) ??
        path.join(process.cwd(), 'defaults/read.txt')
      return new Response(readFileSync(filename, 'utf8'))
    }
    case 'directory': {
      const directory =
        (override ? process.env.TRACING_DIRECTORY : undefined) ??
        path.join(process.cwd(), 'defaults/directory')
      return Response.json(readdirSync(directory).sort())
    }
    case 'join': {
      const directory = path.join(
        (override ? process.env.TRACING_JOIN_ROOT : undefined) ??
          path.join(process.cwd(), 'defaults/join')
      )
      // Keep the consumer opaque to the analyzer: this case must exercise
      // path.join's directory reference, not an independent fs path reference.
      const filename = JSON.parse(JSON.stringify(directory + '/payload.txt'))
      return new Response(readFileSync(filename, 'utf8'))
    }
    case 'spawn': {
      const windows = process.platform === 'win32'
      const executable =
        (override ? process.env.TRACING_EXECUTABLE : undefined) ??
        path.join(process.cwd(), windows ? 'default.cmd' : 'default.sh')
      const result = spawnSync(executable, [], {
        encoding: 'utf8',
        shell: windows,
      })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(result.stderr)
      return new Response(result.stdout.trim())
    }
    case 'bounded': {
      const name = new URL(request.url).searchParams.get('name') ?? 'first'
      return new Response(
        readFileSync(path.join(process.cwd(), 'bounded', `${name}.txt`), 'utf8')
      )
    }
    default:
      return new Response('Unknown case', { status: 404 })
  }
}
