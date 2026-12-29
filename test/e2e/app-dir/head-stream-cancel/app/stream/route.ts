// Streaming Route Handler with NO explicit HEAD export: Next.js synthesizes
// HEAD from GET. The instrumentation makes the stream lifecycle observable
// over HTTP via /stream?mode=stats.
// The 32 MiB per-stream ceiling keeps the leaked producers bounded in CI.
interface StreamStat {
  id: number
  method: string
  bounded: boolean
  active: boolean
  cancel: number
  abort: number
  ticks: number
  bytes: number
  desiredSize: number
}

const metrics = ((globalThis as any).__headStreamMetrics ??= {
  streams: [] as StreamStat[],
  next: 0,
}) as { streams: StreamStat[]; next: number }

export function GET(request: Request) {
  const mode = new URL(request.url).searchParams.get('mode')
  if (mode === 'stats') return Response.json(metrics.streams)

  const stat: StreamStat = {
    id: ++metrics.next,
    method: request.method,
    bounded: mode === 'bounded',
    active: true,
    cancel: 0,
    abort: 0,
    ticks: 0,
    bytes: 0,
    desiredSize: 65536,
  }
  metrics.streams.push(stat)

  let timer: ReturnType<typeof setInterval> | undefined
  function stop() {
    clearInterval(timer)
    stat.active = false
  }
  request.signal.addEventListener(
    'abort',
    () => {
      stat.abort++
      stop()
    },
    { once: true }
  )

  const stream = new ReadableStream(
    {
      start(controller) {
        timer = setInterval(() => {
          stat.ticks++
          if (stat.bytes >= 32 * 1024 * 1024) return // safety ceiling
          if (stat.bounded && (controller.desiredSize ?? 0) <= 0) return
          controller.enqueue(new Uint8Array(16384).fill(65))
          stat.bytes += 16384
          stat.desiredSize = controller.desiredSize ?? 0
        }, 5)
      },
      cancel() {
        stat.cancel++
        stop()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 65536 })
  )

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'x-handler-method': request.method,
    },
  })
}
