import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { retry } from 'next-test-utils'
import { parseTraceEvents } from '../../../lib/parse-trace-file'

describe.each([true, false])('dev compile trace with logging %s', (logging) => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      TEST_DISABLE_LOGGING: logging ? '0' : '1',
      NEXT_EXIT_TIMEOUT_MS: '30000',
    },
  })

  it('writes one cold compile span while the server is running', async () => {
    const outputStart = next.cliOutput.length
    expect(await next.render('/')).toContain('hello world')
    expect(await next.render('/?kind=warm')).toContain('hello world')

    await retry(async () => {
      const events = parseTraceEvents(join(next.testDir, '.next/dev/trace'))
      const compileSpans = events.filter((span) => span.name === 'compile-path')
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'handle-request',
            tags: expect.objectContaining({ url: '/?kind=warm' }),
          }),
        ])
      )
      expect(compileSpans).toHaveLength(1)
      expect(compileSpans[0].tags.trigger).toMatch(/^\/(?:page)?$/)
      expect(compileSpans[0].duration).toBeGreaterThan(0)
    }, 5000)
    await next.stop('SIGTERM')

    const output = next.cliOutput.slice(outputStart)
    if (logging) {
      expect(output).toMatch(/GET \//)
    } else {
      expect(output).not.toMatch(/Compiling |GET \//)
    }
  })
})

describe('dev compile trace after a compilation error', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_EXIT_TIMEOUT_MS: '30000' },
  })

  it('closes the failed compile span and records the next cold route', async () => {
    await next.patchFile(
      'app/broken/page.tsx',
      "export { default } from './missing-module'"
    )
    expect((await next.fetch('/broken')).status).toBe(500)
    await next.deleteFile('app/broken/page.tsx')
    expect(await next.render('/')).toContain('hello world')
    await next.stop('SIGTERM')

    await retry(async () => {
      const triggers = parseTraceEvents(join(next.testDir, '.next/dev/trace'))
        .filter((span) => span.name === 'compile-path' && span.duration > 0)
        .map((span) => span.tags.trigger)
      expect(triggers).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^\/broken(?:\/page)?$/),
          expect.stringMatching(/^\/(?:page)?$/),
        ])
      )
    })
  })
})
