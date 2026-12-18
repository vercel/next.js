import type { Dispatcher } from '../../../../next-devtools/dev-overlay.browser'
import type {
  RequestInsightDelta,
  RequestInsightWindowDelta,
} from '../../../../shared/lib/request-insights'
import type { LiveRequestInsightsSnapshot } from '../../../../shared/lib/request-insights-live'

// The socket owns recovery. Applying a payload never changes connection state
// in the overlay, and no other HMR messages are paused by a Request Insights gap.
export function createRequestInsightsConnection(
  dispatcher: Pick<
    Dispatcher,
    'onRequestInsightsSnapshot' | 'onRequestInsightsUpdate'
  >,
  requestSnapshot: () => boolean
) {
  let state: 'live' | 'paused' | 'awaiting' | 'recovered' | 'blocked' = 'live'
  let supportsRecovery = false

  function pause() {
    if (state === 'recovered' || state === 'awaiting' || state === 'blocked') {
      state = 'blocked'
    } else {
      state = 'paused'
      if (supportsRecovery && requestSnapshot()) state = 'awaiting'
    }
  }

  return {
    sync(
      snapshot: LiveRequestInsightsSnapshot | undefined,
      canRecover: boolean
    ) {
      supportsRecovery = canRecover
      if (dispatcher.onRequestInsightsSnapshot(snapshot ?? { requests: [] })) {
        state =
          state === 'awaiting' || state === 'recovered' || state === 'blocked'
            ? 'recovered'
            : 'live'
      } else {
        pause()
      }
    },
    update(
      mode: 'legacy' | 'window',
      delta: RequestInsightDelta | RequestInsightWindowDelta
    ) {
      if (state !== 'live' && state !== 'recovered') return
      if (!dispatcher.onRequestInsightsUpdate(mode, delta)) pause()
    },
    recover(snapshot: LiveRequestInsightsSnapshot) {
      if (state !== 'awaiting') return
      state = dispatcher.onRequestInsightsSnapshot(snapshot, true)
        ? 'recovered'
        : 'blocked'
    },
  }
}
