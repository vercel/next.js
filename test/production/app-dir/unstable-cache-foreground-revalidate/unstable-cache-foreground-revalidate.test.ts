import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('unstable-cache-foreground-revalidate', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  if (isNextDev) {
    it.skip('should not run in dev mode', () => {})
    return
  }

  it('should block and wait for fresh data when ISR page revalidate time is greater than unstable_cache TTL', async () => {
    // Initial render to warm up cache
    await next.render('/isr-10')

    // Record initial log position
    const initialLogLength = next.cliOutput.length

    // Wait for both ISR and unstable_cache to become stale
    await new Promise((resolve) => setTimeout(resolve, 11000))

    // This request triggers ISR background revalidation
    await next.render('/isr-10')

    // Wait for ISR background revalidation to complete
    await new Promise((resolve) => setTimeout(resolve, 2000))

    // Get logs since the initial render
    const logs = next.cliOutput.substring(initialLogLength)

    const cacheExecutions = [
      ...logs.matchAll(/\[TEST\] unstable_cache callback executed at: (\d+)/g),
    ]
    const completions = [
      ...logs.matchAll(
        /\[TEST\] Page render completed with cache data from: (\d+)/g
      ),
    ]

    if (completions.length === 0) {
      throw new Error('No page completions found in logs')
    }

    const lastCompletion = completions[completions.length - 1]
    const lastCacheExecution =
      cacheExecutions.length > 0
        ? cacheExecutions[cacheExecutions.length - 1]
        : null

    if (!lastCacheExecution) {
      throw new Error(
        `Expected cache execution during ISR revalidation but found none. ` +
          `Cache executions: ${cacheExecutions.length}, Page completions: ${completions.length}`
      )
    }

    const cacheExecutedAt = parseInt(lastCacheExecution[1])
    const cacheDataFrom = parseInt(lastCompletion[1])
    const timeDiff = Math.abs(cacheExecutedAt - cacheDataFrom)

    console.log('ISR revalidation timing:')
    console.log('- Cache executed at:', cacheExecutedAt)
    console.log('- ISR used cache data from:', cacheDataFrom)
    console.log('- Time difference:', timeDiff, 'ms')

    // With foreground revalidation:
    // - ISR waits for fresh data, so timestamps should match (< 1000ms difference)
    // Without foreground revalidation:
    // - ISR uses stale data, so timestamps will be far apart (> 10000ms)
    expect(timeDiff).toBeLessThan(1000)
  })

  it('should propagate foreground revalidation through nested unstable_cache scopes', async () => {
    await next.render('/isr-10-nested')

    const initialLogLength = next.cliOutput.length

    await new Promise((resolve) => setTimeout(resolve, 11000))

    await next.render('/isr-10-nested')
    await new Promise((resolve) => setTimeout(resolve, 2000))

    const logs = next.cliOutput.substring(initialLogLength)
    const cacheExecutions = [
      ...logs.matchAll(
        /\[NESTED TEST\] unstable_cache callback executed at: (\d+)/g
      ),
    ]
    const completions = [
      ...logs.matchAll(
        /\[NESTED TEST\] Page render completed with cache data from: (\d+)/g
      ),
    ]

    const lastCacheExecution = cacheExecutions.at(-1)
    const lastCompletion = completions.at(-1)

    if (!lastCacheExecution || !lastCompletion) {
      throw new Error(
        `Expected nested cache execution and page completion during ISR revalidation. ` +
          `Cache executions: ${cacheExecutions.length}, Page completions: ${completions.length}`
      )
    }

    const cacheExecutedAt = parseInt(lastCacheExecution[1])
    const cacheDataFrom = parseInt(lastCompletion[1])

    expect(Math.abs(cacheExecutedAt - cacheDataFrom)).toBeLessThan(1000)
  })

  it('should return fresh data when a tag is revalidated between two reads in one render', async () => {
    const initialLogLength = next.cliOutput.length
    const page = next.render$('/purge-between-reads/1')

    await retry(() => {
      expect(next.cliOutput.slice(initialLogLength)).toContain(
        '[PURGE TEST] first read done'
      )
    })
    await next.fetch('/api/purge', { method: 'POST' })
    await next.fetch('/api/resume', { method: 'POST' })

    const $ = await page
    const first = JSON.parse($('#first').text())
    const second = $('#second').text()

    expect(second).not.toBe('undefined')
    expect(JSON.parse(second).id).toBe('1')
    expect(JSON.parse(second).generatedAt).toBeGreaterThan(first.generatedAt)
  })
})
