import { NextResponse } from 'next/server'
import fs from 'fs'
import vm from 'vm'
import reference from './reference.svg'

declare const __turbopack_chunks__: (path: string) => string[]

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const entry = searchParams.get('entry') === 'alternate' ? 'alternate' : 'main'
  let chunkPaths: string[]

  switch (searchParams.get('mode')) {
    case 'conditional':
      chunkPaths = __turbopack_chunks__(
        entry === 'main' ? './a.js' : './entries/alternate.js'
      )
      break
    case 'interpolated':
      chunkPaths = __turbopack_chunks__(`./entries/${entry}.js`)
      break
    case 'reference':
      return NextResponse.json({ src: reference.src })
    case 'image':
      chunkPaths = __turbopack_chunks__('./image.js')
      break
    default:
      chunkPaths = __turbopack_chunks__('./a.js')
  }

  const chunkContents = chunkPaths.map((chunk) =>
    fs.readFileSync(chunk, 'utf-8')
  )

  const context = {
    MY_RESULT: undefined,
    URL: class URL {},
    Math: { random: () => 0.1234 },
  }
  vm.createContext(context)

  for (const content of chunkContents) {
    vm.runInContext(content, context)
  }

  return NextResponse.json(context.MY_RESULT)
}
