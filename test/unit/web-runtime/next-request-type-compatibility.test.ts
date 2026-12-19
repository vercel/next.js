import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import ts from 'typescript'

it('allows NextRequest from two installations of the same Next.js version', () => {
  const root = mkdtempSync(join(tmpdir(), 'next-request-type-'))
  try {
    const web = dirname(require.resolve('next/dist/server/web/next-url'))
    for (const copy of ['first', 'second']) {
      const path = join(root, copy)
      mkdirSync(join(path, 'spec-extension'), { recursive: true })
      for (const name of ['next-url.d.ts', 'spec-extension/request.d.ts']) {
        writeFileSync(join(path, name), readFileSync(join(web, name)))
      }
    }

    const fixture = join(root, 'fixture.ts')
    writeFileSync(
      fixture,
      `
import type { NextRequest as First } from './first/spec-extension/request'
import type { NextRequest as Second } from './second/spec-extension/request'

declare const first: First
declare const second: Second
const a: Second = first
const b: First = second
void [a, b]
`
    )

    const program = ts.createProgram([fixture], {
      noEmit: true,
      strict: true,
      // The probe checks structural compatibility of the emitted types,
      // without needing to copy each installation's transitive declarations.
      skipLibCheck: true,
      types: [],
    })
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
      )
    expect(diagnostics).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
