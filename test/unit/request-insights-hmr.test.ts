import {
  createRequestInsightsResyncHandler,
  filterRequestInsightsHmrMessage,
} from 'next/dist/server/dev/request-insights-hmr'
import {
  HMR_MESSAGE_SENT_TO_BROWSER as HMR,
  type HmrMessageSentToBrowser,
  type SyncMessage,
} from 'next/dist/server/dev/hot-reloader-types'
import { isRequestInsightsHmrAllowed } from 'next/dist/server/lib/router-utils/block-cross-site-dev'
import type { RequestInsightDelta } from 'next/dist/shared/lib/request-insights'
import { createRequestInsightsConnection } from 'next/dist/client/dev/hot-reloader/app/request-insights-connection'

describe('Request Insights HMR eligibility', () => {
  const hmrPath = '/dev/_next/hmr'
  const allowedOrigins = ['team.example.test', '*.preview.example.test']
  const hostname = 'dev.example.test'

  it.each([
    'http://localhost:3000',
    'http://app.localhost:3000',
    'http://dev.example.test:3000',
    'https://team.example.test',
    'https://app.preview.example.test',
  ])('allows %s on the configured HMR route', (origin) => {
    expect(
      isRequestInsightsHmrAllowed(
        { url: `${hmrPath}?id=document`, headers: { origin } },
        hmrPath,
        allowedOrigins,
        hostname
      )
    ).toBe(true)
  })

  it.each([undefined, 'null', 'not-an-origin', 'https://other.example.test'])(
    'does not grant diagnostics to origin %s',
    (origin) => {
      expect(
        isRequestInsightsHmrAllowed(
          { url: hmrPath, headers: { origin } },
          hmrPath,
          allowedOrigins,
          hostname
        )
      ).toBe(false)
    }
  )

  it.each(['/dev/about', '/_next/hmr'])(
    'does not grant diagnostics on %s when HMR has a prefix',
    (url) => {
      expect(
        isRequestInsightsHmrAllowed(
          { url, headers: { origin: 'http://localhost:3000' } },
          hmrPath,
          allowedOrigins,
          hostname
        )
      ).toBe(false)
    }
  )
})

describe('Request Insights HMR message filtering', () => {
  const insight: RequestInsightDelta = {
    requestId: 'request-1',
    htmlRequestId: 'document',
    kind: 'request',
    source: 'page',
    status: 'ok',
    startTime: 100,
    spanOffset: 0,
    fetchOffset: 0,
    spans: [],
    fetches: [],
  }

  it.each([false, true])(
    'pauses deltas and only accepts one recovery reply (valid: %s)',
    (valid) => {
      const dispatch = {
        onRequestInsightsSnapshot: jest
          .fn()
          .mockReturnValueOnce(true)
          .mockReturnValue(valid),
        onRequestInsightsUpdate: jest
          .fn()
          .mockReturnValueOnce(false)
          .mockReturnValue(true),
      }
      const request = jest.fn(() => true)
      const socket = createRequestInsightsConnection(dispatch, request)
      const snapshot = { requests: [{ ...insight, spanWindowStart: 0 }] }
      socket.sync(snapshot, true)
      socket.recover(snapshot) // unsolicited
      socket.update('legacy', insight)
      socket.update('legacy', insight) // not applied while awaiting snapshot
      expect(dispatch.onRequestInsightsUpdate).toHaveBeenCalledTimes(1)
      expect(dispatch.onRequestInsightsSnapshot).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledTimes(1)
      socket.recover(snapshot)
      socket.recover(snapshot)
      socket.update('legacy', insight)
      expect(dispatch.onRequestInsightsUpdate).toHaveBeenCalledTimes(
        valid ? 2 : 1
      )
      expect(dispatch.onRequestInsightsSnapshot).toHaveBeenCalledTimes(2)
      expect(request).toHaveBeenCalledTimes(1)
    }
  )

  it('keeps ordinary SYNC fields and does not mutate the shared snapshot', () => {
    const ordinarySync: SyncMessage = {
      type: HMR.SYNC,
      hash: 'build',
      errors: [{ message: 'Sample build error' }],
      warnings: [],
      versionInfo: { installed: '0.0.0', staleness: 'unknown' },
      hasVulnerabilityInsight: false,
      devIndicator: { disabledUntil: 0 },
    }
    const sync: SyncMessage = {
      ...ordinarySync,
      requestInsights: { requests: [{ ...insight, spanWindowStart: 0 }] },
      requestInsightsResync: true,
    }
    expect(filterRequestInsightsHmrMessage(sync, false)).toStrictEqual(
      ordinarySync
    )
    expect(filterRequestInsightsHmrMessage(sync, true)).toBe(sync)
    expect(sync.requestInsights?.requests).toHaveLength(1)
  })

  it('only passes Request Insights updates to eligible connections', () => {
    const messages: HmrMessageSentToBrowser[] = [
      { type: HMR.REQUEST_INSIGHTS_UPDATE, insight },
      {
        type: HMR.REQUEST_INSIGHTS_WINDOW_UPDATE,
        insight: { ...insight, spanWindowStart: 0 },
      },
      {
        type: HMR.REQUEST_INSIGHTS_SNAPSHOT,
        snapshot: { requests: [{ ...insight, spanWindowStart: 0 }] },
      },
    ]
    for (const message of messages) {
      expect(filterRequestInsightsHmrMessage(message, false)).toBeNull()
      expect(filterRequestInsightsHmrMessage(message, true)).toBe(message)
    }
    const building = { type: HMR.BUILDING } as const
    expect(filterRequestInsightsHmrMessage(building, false)).toBe(building)
  })
})

it('does not enable Request Insights recovery on an ineligible socket', () => {
  const send = jest.fn()
  const resync = createRequestInsightsResyncHandler(false, send)
  resync?.()
  expect(send).not.toHaveBeenCalled()
})
