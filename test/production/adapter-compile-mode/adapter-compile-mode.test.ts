import { readFile, stat } from 'node:fs/promises'
import { nextTestSetup } from 'e2e-utils'
import type { NextAdapter } from 'next'

describe('adapter outputs for a custom 500 page', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  async function build(mode?: 'compile' | 'generate') {
    await next.remove('build-complete.json')
    const result = await next.build({
      args: mode ? ['--experimental-build-mode', mode] : [],
    })
    if (result.exitCode !== 0) {
      throw new Error(`Build failed (${result.exitCode}):\n${result.cliOutput}`)
    }
    const outputs: Parameters<NextAdapter['onBuildComplete']>[0]['outputs'] =
      await next.readJSON('build-complete.json')
    return outputs
  }

  async function expectStatic500(outputs: Awaited<ReturnType<typeof build>>) {
    const page = outputs.staticFiles.find(
      (output) => output.pathname === '/500'
    )
    expect(page?.filePath).toMatch(/[/\\]500\.html$/)
    expect(await readFile(page!.filePath, 'utf8')).toContain('Custom 500 page')
  }

  it('reports a compiled page until generate produces the HTML', async () => {
    const outputs = await build('compile')
    expect(
      outputs.staticFiles.find((output) => output.pathname === '/500')
    ).toBeUndefined()
    const page = outputs.pages.find((output) => output.pathname === '/500')
    expect(page?.filePath).toMatch(/[/\\]500\.js$/)
    expect((await stat(page!.filePath)).isFile()).toBe(true)

    await expectStatic500(await build('generate'))
  })

  it('reports the custom 500 HTML in a default build', async () => {
    await expectStatic500(await build())
  })
})
