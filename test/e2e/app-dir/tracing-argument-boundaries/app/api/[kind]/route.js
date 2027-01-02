import { readFileSync } from 'node:fs'
import path from 'node:path'

function nullishPath(value) {
  return value ?? path.join(process.cwd(), 'defaults/value.txt')
}

function defaultParameterPath(
  value = path.join(process.cwd(), 'defaults/value.txt')
) {
  return value
}

export async function GET(request, context) {
  const { kind } = await context.params
  const argument = new URL(request.url).searchParams.get('argument')

  switch (kind) {
    case 'nullish': {
      let filename
      switch (argument) {
        case 'environment':
          filename = nullishPath(process.env.TRACING_HELPER_PATH)
          break
        case 'null':
          filename = nullishPath(null)
          break
        case 'undefined':
          filename = nullishPath(undefined)
          break
        default:
          filename = nullishPath()
      }
      return new Response(readFileSync(filename, 'utf8'))
    }
    case 'parameter': {
      let filename
      switch (argument) {
        case 'environment':
          filename = defaultParameterPath(process.env.TRACING_HELPER_PATH)
          break
        case 'undefined':
          filename = defaultParameterPath(undefined)
          break
        default:
          filename = defaultParameterPath()
      }
      return new Response(readFileSync(filename, 'utf8'))
    }
    case 'callback': {
      // The analyzer binds the item, but does not currently bind the index.
      // Missing analysis bindings must not mean a missing runtime argument:
      // map supplies 0 and 1, so this default must never select missing.txt.
      const values = ['first', 'second'].map((item, index = 'missing') => {
        const filename = path.join(process.cwd(), 'callbacks', `${index}.txt`)
        return `${item}: ${readFileSync(filename, 'utf8').trim()}`
      })
      return Response.json(values)
    }
    default:
      return new Response('Unknown case', { status: 404 })
  }
}
