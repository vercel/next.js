import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { retry } from 'next-test-utils'
import type { RequestInsight } from 'next/dist/shared/lib/request-insights'
import { parseTraceEvents } from '../../../lib/parse-trace-file'

describe.each([
  { logging: true, insights: true },
  { logging: false, insights: true },
  { logging: false, insights: false },
])(
  'dev compile trace ($logging logging, $insights insights)',
  ({ logging, insights }) => {
    const { next } = nextTestSetup({
      files: __dirname,
      env: {
        TEST_DISABLE_LOGGING: logging ? '0' : '1',
        TEST_ENABLE_REQUEST_INSIGHTS: insights ? '1' : '0',
        NEXT_EXIT_TIMEOUT_MS: '30000',
      },
    })

    it('records a cold compilation once, including with logging disabled', async () => {
      const outputStart = next.cliOutput.length
      expect(await next.render('/')).toContain('hello world')
      expect(await next.render('/?kind=warm')).toContain('hello world')
      const endpoint = '/_next/development/request-insights'
      const insightSpans = insights
        ? await retry(async () => {
            const snapshot = (await (await next.fetch(endpoint)).json()) as {
              requests: RequestInsight[]
            }
            const matches = snapshot.requests.flatMap((request) =>
              request.spans
                .filter(
                  (span) =>
                    span.attributes?.['next.span_type'] === 'compile-path'
                )
                .map((span) => ({ kind: request.kind, span }))
            )
            expect(matches).toHaveLength(1)
            expect(matches[0].kind).toBe('request')
            return matches
          })
        : undefined
      if (!insights) expect((await next.fetch(endpoint)).status).toBe(404)

      await retry(async () => {
        const events = parseTraceEvents(join(next.testDir, '.next/dev/trace'))
        const compileSpans = events.filter(
          (span) => span.name === 'compile-path'
        )
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'handle-request',
              tags: expect.objectContaining({ url: '/?kind=warm' }),
            }),
          ])
        )
        expect(compileSpans).toHaveLength(1)
        const [fileSpan] = compileSpans
        expect(fileSpan.tags.trigger).toMatch(/^\/(?:page)?$/)
        expect(fileSpan.duration).toBeGreaterThan(0)
        if (insightSpans) {
          const [{ span }] = insightSpans
          // Preserve the existing Request Insights attribute allowlist.
          expect(span.attributes?.trigger).toBeUndefined()
          expect(span.startTime).toBe(fileSpan.startTime)
          // The file writer truncates the shared duration to microseconds.
          expect(
            Math.abs(span.durationMs - fileSpan.duration / 1000)
          ).toBeLessThan(0.002)
        }
      }, 5000)
      await next.stop('SIGTERM')

      const output = next.cliOutput.slice(outputStart)
      if (logging) {
        expect(output).toMatch(/GET \//)
      } else {
        expect(output).not.toMatch(/Compiling |GET \//)
      }
    })
  }
)

describe('dev compile trace after a compilation error', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      NEXT_EXIT_TIMEOUT_MS: '30000',
      TEST_ENABLE_REQUEST_INSIGHTS: '1',
    },
  })

  it('closes the failed compile span and records the next cold route', async () => {
    await next.patchFile(
      'app/broken/page.tsx',
      "export { default } from './missing-module'"
    )
    expect((await next.fetch('/broken')).status).toBe(500)
    await next.deleteFile('app/broken/page.tsx')
    expect(await next.render('/')).toContain('hello world')
    await retry(async () => {
      const response = await next.fetch('/_next/development/request-insights')
      expect(response.ok).toBe(true)
      const { requests } = (await response.json()) as {
        requests: RequestInsight[]
      }
      const compileStatuses = (route: string) =>
        requests
          .filter((request) => request.url === route)
          .flatMap((request) => request.spans)
          .filter(
            (span) => span.attributes?.['next.span_type'] === 'compile-path'
          )
          .map((span) => span.status)
      // The error response can also cause a successful fallback compilation.
      expect(compileStatuses('/broken')).toContain('error')
      expect(compileStatuses('/')).toEqual(['ok'])
    })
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
