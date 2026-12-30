import { Session, url, type Debugger } from 'node:inspector'
import { connection } from 'next/server'

// Lists the fake functions React created for Server Component stack frames.
export async function GET() {
  await connection()

  const scripts: Array<{ url: string; sourceMapURL: string }> = []
  // An in-process session doesn't open an inspector port. Next.js therefore
  // doesn't consider a debugger to be attached, which would change the source
  // maps of the fake functions.
  const session = new Session()
  session.connect()
  try {
    session.on(
      'Debugger.scriptParsed',
      ({ params }: { params: Debugger.ScriptParsedEventDataType }) => {
        if (params.url.startsWith('about://React/')) {
          scripts.push({
            url: params.url,
            // Inlined source maps are too large to print.
            sourceMapURL: (params.sourceMapURL ?? '').slice(0, 50),
          })
        }
      }
    )
    // Reports every script that is still alive.
    session.post('Debugger.enable')
  } finally {
    session.disconnect()
  }

  return Response.json({ isInspectorActive: url() !== undefined, scripts })
}
