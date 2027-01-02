import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import stripAnsi from 'strip-ansi'

describe('server-hmr-source-map-memory', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Node.js never releases the source map of an eval'd script, and React evals
  // a fake function for every Server Component stack frame it hasn't seen yet.
  // Inlining the module's source map into each of them leaked memory on every
  // edit that moved the frames.
  it('does not inline source maps into fake functions while keeping their frames sourcemapped', async () => {
    await next.render('/')

    for (let edit = 1; edit <= 3; edit++) {
      const outputIndex = next.cliOutput.length
      await next.patchFile('app/page.tsx', (content) =>
        content.replace('// Edits', `// Edit ${edit}\n// Edits`)
      )

      await retry(async () => {
        await next.render('/')
        const output = stripAnsi(next.cliOutput.slice(outputIndex))
        expect(output).toContain(
          'Error: ssr-owner-stack' +
            `\n    at ServerComponent (app/page.tsx:${6 + edit}:10)` +
            `\n    at Page (app/page.tsx:${10 + edit}:10)` +
            '\n'
        )
      })
    }

    const { isInspectorActive, scripts } = await next
      .fetch('/fake-functions')
      .then((response) => response.json())

    expect(isInspectorActive).toBe(false)
    // The frames of evaluated modules need the virtual URL to be sourcemapped.
    expect(scripts).not.toBeEmpty()
    expect(
      scripts.filter((script: { sourceMapURL: string }) =>
        script.sourceMapURL.startsWith('data:')
      )
    ).toEqual([])
  })
})
