import { randomBytes } from 'node:crypto'
import { getActiveRequestSpanParent } from './local-span-recorder'
import { createLocalSpanId } from './local-span-ids'
import { startRequestInsight } from './request-insights'
import {
  applyRequestIdentity,
  getCurrentRequestIdentity,
  type RequestIdentity,
} from './request-insights-span-recorder'
import {
  captureLocalSpanRecorder,
  isLocalSpanSinkActive,
  isRequestInsightsEnabled,
  type SpanStoreAttributes,
  type SpanStoreRecord,
} from './span-store'
import { getTimestamp } from './utils'

export type DevActivity = {
  finish(status?: 'ok' | 'error', endTime?: number, error?: unknown): void
}

type Background = {
  identity: RequestIdentity & { requestId: string }
  started: boolean
}
type ActivityState = {
  traceId: string
  spanId: string
  background: Background
}
const activeBackground = new WeakMap<DevActivity, ActivityState>()

export type DevStartupActivity = {
  startTime: number
  attributes: SpanStoreAttributes
  activity?: DevActivity
}

/** Observe an operation independently of the legacy file trace. */
export function beginDevActivity(
  name: string,
  options: {
    attributes?: SpanStoreAttributes
    parent?: DevActivity
    startTime?: number
    type?: string
    standalone?: true
  } = {}
): DevActivity | undefined {
  if (!process.env.__NEXT_DEV_SERVER) return
  try {
    const scoped = isLocalSpanSinkActive()
    if (!scoped && !isRequestInsightsEnabled()) return

    const request = options.standalone ? {} : getCurrentRequestIdentity()
    const backgroundParent =
      !request.requestId && options.parent
        ? activeBackground.get(options.parent)
        : undefined
    const parent = request.requestId
      ? getActiveRequestSpanParent(request.requestId)
      : backgroundParent
    const spanId = createLocalSpanId(parent?.spanId)
    const traceId = parent?.traceId ?? randomBytes(16).toString('hex')
    const background: Background | undefined = request.requestId
      ? undefined
      : (backgroundParent?.background ?? {
          identity: {
            requestId: spanId,
            htmlRequestId: spanId,
            requestInsightSource: 'background',
            route: name,
          },
          started: false,
        })
    const isRoot = background !== undefined && parent === undefined
    const deliver = captureLocalSpanRecorder()
    const startTime = options.startTime ?? getTimestamp()
    let finished = false
    const activity: DevActivity = {
      finish(status = 'ok', endTime = getTimestamp(), error) {
        if (finished) return
        finished = true
        activeBackground.delete(activity)
        try {
          if (background && !scoped && !background.started) {
            startRequestInsight({
              requestId: background.identity.requestId,
              source: 'background',
              route: background.identity.route,
            })
            background.started = true
          }
          let errorDetails: SpanStoreRecord['error']
          if (status === 'error' && error instanceof Error) {
            try {
              errorDetails = { type: error.name, message: error.message }
            } catch {
              // Unreadable details do not suppress the error status.
            }
          }
          const record: SpanStoreRecord = {
            name,
            category: 'nextjs',
            timestamp: endTime,
            startTime,
            durationMs: Math.max(0, endTime - startTime),
            status,
            error: errorDetails,
            traceId,
            spanId,
            parentSpanId: parent?.spanId,
            requestInsightRoot: isRoot,
            attributes: {
              ...options.attributes,
              ...(status === 'error' && { failed: true }),
              ...(errorDetails?.type && { 'error.type': errorDetails.type }),
              'next.span_category': 'nextjs',
              'next.span_type': options.type ?? name,
              'next.span_name': name,
            },
          }
          applyRequestIdentity(record, background?.identity ?? request)
          deliver([record])
        } catch {
          // Diagnostics must not disrupt the operation or its original error.
        }
      },
    }
    if (background) {
      activeBackground.set(activity, { traceId, spanId, background })
    }
    return activity
  } catch {
    // Dev diagnostics are best-effort, including at operation start.
  }
}

export async function withDevActivity<T>(
  activity: DevActivity | undefined,
  perform: () => T | Promise<T>
): Promise<T> {
  try {
    const result = await perform()
    activity?.finish()
    return result
  } catch (error) {
    activity?.finish('error', undefined, error)
    throw error
  }
}
