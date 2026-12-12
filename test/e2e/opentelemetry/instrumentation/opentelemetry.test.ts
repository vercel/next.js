import { isNextDev } from 'e2e-utils'
import type { RequestInsightsSnapshot } from 'next/dist/shared/lib/request-insights'
import { retry } from 'next-test-utils'
import { setupOpenTelemetry } from '../instrumentation-test-utils'
import { runOpenTelemetryRequestTests } from '../opentelemetry-request-test-utils'

describe('opentelemetry - default', () => {
  runOpenTelemetryRequestTests({ router: 'app router' })
})

if (isNextDev) {
  describe.each([
    { mode: 'default', verbose: '0', sample: 'true' },
    { mode: 'verbose', verbose: '1', sample: 'true' },
    { mode: 'not sampled', verbose: '0', sample: 'false' },
  ])('stream error request spans ($mode)', ({ verbose, sample }) => {
    const {
      next: { next },
      getCollector,
    } = setupOpenTelemetry({
      env: { NEXT_OTEL_VERBOSE: verbose, TEST_OTEL_SAMPLE: sample },
    })
    const target = '/api/app/param/stream-error'
    const spanType = 'BaseServer.handleRequest'
    const message = 'failed to pipe response'

    it('keeps the committed 200 and records the exception once on the request span', async () => {
      const response = await next.fetch(target)
      expect(response.status).toBe(200)
      await expect(response.text()).rejects.toThrow()

      await retry(async () => {
        const snapshotResponse = await next.fetch(
          '/_next/development/request-insights'
        )
        expect(snapshotResponse.status).toBe(200)
        const { requests }: RequestInsightsSnapshot =
          await snapshotResponse.json()
        const request = requests.find((insight) => insight.url === target)
        expect(request).toMatchObject({ status: 'error' })
        const roots = request!.spans.filter(
          (span) => span.attributes?.['next.span_type'] === spanType
        )
        expect(roots).toHaveLength(1)
        const [root] = roots
        expect(root).toMatchObject({
          status: 'error',
          attributes: { 'http.status_code': 200 },
          error: { type: 'Error', message },
        })
        expect(
          root.events?.filter((event) => event.name === 'exception')
        ).toHaveLength(1)
        expect(
          request!.spans.filter((span) =>
            span.events?.some((event) => event.name === 'exception')
          )
        ).toEqual([root])

        const spans = getCollector().getSpans()
        const exported = spans.filter(
          (span) =>
            span.attributes?.['next.span_type'] === spanType &&
            span.attributes?.['http.target'] === target
        )
        if (sample === 'false') {
          expect(exported).toEqual([])
        } else {
          expect(exported).toHaveLength(1)
          const [requestSpan] = exported
          expect(requestSpan).toMatchObject({
            id: root.spanId,
            status: { code: 2, message },
            attributes: { 'http.status_code': 200, 'error.type': 'Error' },
          })
          expect(
            requestSpan.events?.filter((event) => event.name === 'exception')
          ).toHaveLength(1)
          expect(
            spans.filter(
              (span) =>
                span.traceId === requestSpan.traceId &&
                span.events?.some((event) => event.name === 'exception')
            )
          ).toEqual([requestSpan])
        }
      })
    })
  })
}
