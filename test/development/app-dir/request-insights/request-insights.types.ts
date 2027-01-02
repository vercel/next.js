export type RequestInsight = {
  requestId: string
  parentRequestId?: string
  kind: 'request' | 'instant-insights'
  source:
    | 'page'
    | 'app-route'
    | 'pages-api'
    | 'image'
    | 'asset'
    | 'proxy'
    | 'unknown'
  proxyStatus?: 'matched' | 'bypassed'
  htmlRequestId: string
  route: string
  url?: string
  startTime: number
  durationMs?: number
  completedAt?: number
  status: 'ok'
  rscPayload?: {
    status: 'complete' | 'incomplete' | 'unavailable'
    boundaries?: Array<{ name: string; instances: number; bytes: number }>
  }
  spans: Array<{
    name?: string
    traceId?: string
    spanId?: string
    parentSpanId?: string
    startTime?: number
    durationMs?: number
    status?: 'ok' | 'error'
    attributes?: Record<string, string | number | boolean>
    events?: Array<{
      name: string
      attributes?: Record<string, string | number | boolean>
    }>
    links?: Array<{
      traceId: string
      spanId: string
      attributes?: Record<string, string | number | boolean>
    }>
  }>
  fetches: Array<{
    parentSpanId?: string
    startTime?: number
    durationMs: number
    statusCode: number
    cacheStatus: string
    cacheReason?: string
    method: string
    url: string
  }>
}
