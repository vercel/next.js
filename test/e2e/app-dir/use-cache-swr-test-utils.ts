import { nextTestSetup } from 'e2e-utils'
import { findPort } from 'next-test-utils'
import stripAnsi from 'strip-ansi'
import { createTestDataServer } from 'test-data-service/writer'

export function setupUseCacheSWR(files: string) {
  const { next, isNextDev } = nextTestSetup({
    files,
    skipStart: true,
    env: { NEXT_PRIVATE_DEBUG_CACHE: '1' },
  })

  // Each data-service request produces a new value. Holding the tested key
  // pauses background revalidation. Holding foregroundCacheKey pauses a
  // separate cold fill so the final prerender cannot start yet.
  const dataRequestCountsByKey = new Map<string, number>()
  const heldResponseKeys = new Set<string>()
  const pendingResponseResolversByKey = new Map<string, Array<() => void>>()
  let dataServer: ReturnType<typeof createTestDataServer>

  function releaseDataResponses(key: string) {
    heldResponseKeys.delete(key)
    pendingResponseResolversByKey.get(key)?.forEach((resolveResponse) => {
      resolveResponse()
    })
    pendingResponseResolversByKey.delete(key)
  }

  beforeAll(async () => {
    dataServer = createTestDataServer((key, response) => {
      const requestCount = (dataRequestCountsByKey.get(key) ?? 0) + 1
      dataRequestCountsByKey.set(key, requestCount)
      const resolveResponse = () => response.resolve(`${key}-v${requestCount}`)
      if (heldResponseKeys.has(key)) {
        const responseResolvers = pendingResponseResolversByKey.get(key) ?? []
        responseResolvers.push(resolveResponse)
        pendingResponseResolversByKey.set(key, responseResolvers)
      } else {
        resolveResponse()
      }
    })
    const port = await findPort()
    dataServer.listen(port)
    next.env.TEST_DATA_SERVICE_URL = `http://localhost:${port}`
    await next.start()
    if (isNextDev) {
      // Compile both pages before `warmData()` creates the entries under test.
      // Neither request has an `id`, so both pages skip their cached functions.
      await next.render('/caller-context')
      await next.render('/caller-context/foreground-first')
    }
  })

  afterAll(() => dataServer?.close())

  return {
    next,
    dataRequestCountsByKey,
    heldResponseKeys,
    releaseDataResponses,
  }
}

export function getCacheOutput(output: string) {
  return stripAnsi(output)
    .split('\n')
    .filter((line) => !line.includes(' Cache '))
    .join('\n')
}
