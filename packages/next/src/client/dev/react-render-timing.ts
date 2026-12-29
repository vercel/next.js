import { HMR_MESSAGE_SENT_TO_SERVER } from '../../server/dev/hot-reloader-types'
import type { ReactTimingRecord } from '../../shared/lib/react-debug-timing'
import {
  getMaxLiveCompletedRequestInsights,
  MAX_LIVE_COMPLETED_REQUEST_INSIGHTS,
} from '../../shared/lib/request-insights'
import {
  copyBrowserReactTimingRecord,
  isBrowserReactTimingRecord,
  MAX_BROWSER_REACT_TIMING_BATCH,
  MAX_BROWSER_REACT_TIMING_MESSAGE_LENGTH,
  MAX_BROWSER_REACT_TIMING_QUEUE,
} from '../../shared/lib/react-debug-timing-transport'

let observer: PerformanceObserver | undefined
const observedRequests = new Map<
  string,
  (timing: Omit<ReactTimingRecord, 'id'>) => void
>()

function observeMeasures(): boolean {
  if (observer) return true
  if (typeof PerformanceObserver === 'undefined') return false

  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        try {
          const metadata = (entry as PerformanceMeasure).detail?.react
          if (
            entry.entryType !== 'measure' ||
            metadata?.version !== 1 ||
            typeof metadata.requestId !== 'string' ||
            (metadata.kind !== 'component' && metadata.kind !== 'await') ||
            typeof metadata.environment !== 'string' ||
            (metadata.outcome !== 'completed' &&
              metadata.outcome !== 'errored' &&
              metadata.outcome !== 'aborted')
          ) {
            continue
          }
          // React decorates component measure names for its performance track.
          // Await labels can contain IO details, so use a fixed label instead.
          const suffix = ` [${metadata.environment}]`
          const name = entry.name.replace(/^\u200b/, '')
          observedRequests.get(metadata.requestId)?.({
            kind: metadata.kind,
            name:
              metadata.kind === 'await'
                ? 'async work'
                : (name.endsWith(suffix)
                    ? name.slice(0, -suffix.length)
                    : name
                  ).slice(0, 256),
            environment: metadata.environment.slice(0, 64),
            outcome: metadata.outcome,
            startTime: performance.timeOrigin + entry.startTime,
            durationMs: entry.duration,
          })
        } catch {
          // Entries from unrelated code must not interrupt collection.
        }
      }
    })
    observer.observe({ type: 'measure' })
    return true
  } catch {
    observer?.disconnect()
    observer = undefined
    return false
  }
}

let sendMessage: ((message: string) => boolean | void) | undefined
let nextDecoderId = 0
// Only primitive records waiting for the initial HMR connection, never decoded
// roots or responses. Bound the number of pending decoders as well as records.
const pending = new Set<() => void>()
let pendingOverflow = false
const dropped = new Map<string, string>()

export function setReactTimingSender(
  sender: ((message: string) => boolean | void) | undefined
): void {
  sendMessage = sender
  if (sender) {
    if (pendingOverflow) {
      pendingOverflow = false
      console.warn(
        '[Request Insights] Some React timings were dropped while the development connection was unavailable.'
      )
    }
    for (const [requestId, decoderId] of dropped) {
      try {
        if (
          sender(
            JSON.stringify({
              event: HMR_MESSAGE_SENT_TO_SERVER.REACT_DEBUG_TIMINGS,
              requestId,
              decoderId,
              partial: true,
              records: [],
            })
          ) === false
        ) {
          sendMessage = undefined
          return
        }
      } catch {
        sendMessage = undefined
        return
      }
      dropped.delete(requestId)
    }
    for (const flush of [...pending]) flush()
  }
}

export function observeReactTimings(
  requestId: string | undefined
): string | undefined {
  if (!requestId || observedRequests.has(requestId) || !observeMeasures()) {
    return undefined
  }
  // The observer can run after decoding has finished. Keep a bounded lookup
  // by React's explicit request ID rather than consulting current navigation.
  if (observedRequests.size >= MAX_LIVE_COMPLETED_REQUEST_INSIGHTS) {
    const oldest = observedRequests.keys().next().value
    if (oldest !== undefined) observedRequests.delete(oldest)
  }
  const decoderId = String(nextDecoderId++)
  let nextRecordId = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let partial = false
  let partialReported = false
  const records: ReactTimingRecord[] = []

  function flush() {
    if (!sendMessage) {
      if (
        pending.size >= MAX_BROWSER_REACT_TIMING_BATCH &&
        !pending.has(flush)
      ) {
        records.length = 0
        partial = true
        pendingOverflow = true
        if (requestId && !dropped.has(requestId)) {
          // One offline marker per request the overlay can retain.
          if (dropped.size >= getMaxLiveCompletedRequestInsights()) {
            const oldest = dropped.keys().next().value
            if (oldest !== undefined) dropped.delete(oldest)
          }
          dropped.set(requestId, decoderId)
        }
      } else {
        pending.add(flush)
      }
      return
    }
    pending.delete(flush)
    while (records.length > 0 || (partial && !partialReported)) {
      const batch = records.slice(0, MAX_BROWSER_REACT_TIMING_BATCH)
      const payload = {
        event: HMR_MESSAGE_SENT_TO_SERVER.REACT_DEBUG_TIMINGS,
        requestId,
        decoderId,
        partial: partial || undefined,
        records: batch,
      }
      let message = JSON.stringify(payload)
      while (
        message.length > MAX_BROWSER_REACT_TIMING_MESSAGE_LENGTH &&
        batch.length > 1
      ) {
        batch.pop()
        message = JSON.stringify(payload)
      }
      let sent = false
      try {
        sent = sendMessage(message) !== false
      } catch {
        // A socket can close between readiness checking and send(). Keep this
        // bounded batch for the next connection, without a polling timer.
      }
      if (!sent) {
        sendMessage = undefined
        pending.add(flush)
        return
      }
      records.splice(0, batch.length)
      partialReported ||= partial
    }
  }

  observedRequests.set(requestId, (timing) => {
    const record = { ...timing, id: `decoded:${nextRecordId++}` }
    // A single callback can deliver more entries than fit in the queue.
    if (records.length >= MAX_BROWSER_REACT_TIMING_QUEUE && sendMessage) {
      flush()
    }
    if (
      records.length < MAX_BROWSER_REACT_TIMING_QUEUE &&
      isBrowserReactTimingRecord(record)
    ) {
      records.push(copyBrowserReactTimingRecord(record))
    } else {
      partial = true
    }
    if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined
        flush()
      }, 0)
    }
  })
  return requestId
}
