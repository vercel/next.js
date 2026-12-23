import {
  getRequestInsightRelation,
  type RequestInsightProxyStatus,
  type RequestInsightSource,
} from '../../../shared/lib/request-insights'
import type { LocalSpanParent } from './span-store'
import type { BrowserReactTimingState } from './browser-react-timings'

export const MAX_BROWSER_REACT_TIMING_REQUEST_BYTES = 8 * 1024 * 1024
export const MAX_BROWSER_REACT_TIMING_TOTAL_BYTES = 32 * 1024 * 1024

export type DebugRequestIdentity = RequestInsightIdentity & {
  debugRequestId?: string
}

export type RequestInsightIdentity = Readonly<{
  requestId?: string
  parentRequestId?: string
  source?: RequestInsightSource
  proxyStatus?: RequestInsightProxyStatus
  htmlRequestId?: string
  route?: string
  url?: string
}>

type Correlation = {
  debugKey: string
  identity: DebugRequestIdentity & { requestId: string }
  parent: LocalSpanParent | undefined
  browserTimings: BrowserReactTimingState
}

type DebugIndexEntry = { requestIds: Set<string>; ambiguous: boolean }

export class RequestInsightCorrelations {
  private retainedBrowserTimingBytes = 0
  private readonly requests = new Map<string, Correlation>()
  // Lookups are indexed by the owning document and the browser's supplied ID.
  // Once ambiguous, a key stays ambiguous until its last member is removed.
  private readonly debugIndex = new Map<string, DebugIndexEntry>()

  register(identity: DebugRequestIdentity & { requestId: string }): void {
    const debugRequestId =
      identity.debugRequestId ??
      (identity.requestId === identity.htmlRequestId
        ? identity.requestId
        : undefined)
    if (
      !debugRequestId ||
      !identity.htmlRequestId ||
      getRequestInsightRelation(identity).kind !== 'request'
    )
      return

    const { requestId, htmlRequestId } = identity
    const debugKey = `${htmlRequestId}:${debugRequestId}`
    const existing = this.requests.get(requestId)
    if (existing?.debugKey === debugKey) {
      existing.identity = identity
      return
    }
    if (existing) this.remove(requestId)

    let entry = this.debugIndex.get(debugKey)
    if (!entry) {
      entry = { requestIds: new Set(), ambiguous: false }
      this.debugIndex.set(debugKey, entry)
    }
    if (entry.requestIds.size > 0) entry.ambiguous = true
    entry.requestIds.add(requestId)

    const browserTimings: BrowserReactTimingState = {
      decoders: new Map(),
      recordCount: 0,
      byteLength: 0,
      reserve: (bytes) => {
        if (
          this.requests.get(requestId)?.browserTimings !== browserTimings ||
          browserTimings.byteLength + bytes >
            MAX_BROWSER_REACT_TIMING_REQUEST_BYTES ||
          this.retainedBrowserTimingBytes + bytes >
            MAX_BROWSER_REACT_TIMING_TOTAL_BYTES
        )
          return false
        this.retainedBrowserTimingBytes += bytes
        browserTimings.byteLength += bytes
        return true
      },
      exhausted: false,
      partialReported: false,
    }
    this.requests.set(requestId, {
      debugKey,
      identity,
      parent: undefined,
      browserTimings,
    })
  }

  remove(requestId: string): void {
    const context = this.requests.get(requestId)
    if (!context) return
    this.requests.delete(requestId)
    this.retainedBrowserTimingBytes -= context.browserTimings.byteLength
    const entry = this.debugIndex.get(context.debugKey)
    if (entry) {
      entry.requestIds.delete(requestId)
      if (entry.requestIds.size === 0) this.debugIndex.delete(context.debugKey)
    }
  }

  clear(): void {
    this.requests.clear()
    this.debugIndex.clear()
    this.retainedBrowserTimingBytes = 0
  }

  getByRequestId(requestId: string) {
    return this.requests.get(requestId)
  }

  get(debugRequestId: string, htmlRequestId: string) {
    const entry = this.debugIndex.get(`${htmlRequestId}:${debugRequestId}`)
    if (!entry || entry.ambiguous) return undefined
    const requestId = entry.requestIds.values().next().value
    return requestId === undefined ? undefined : this.requests.get(requestId)
  }
}
