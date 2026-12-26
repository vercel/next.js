import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import { findPort, retry } from 'next-test-utils'
import { createTestDataServer } from 'test-data-service/writer'

// This suite lives in test/production because it needs to control and assert
// a cross-request "use cache" join inside a single `next start` process, and
// compare the prerender output that this process writes to `.next`. A
// deployment can't force two regenerations to share one in-flight fill.

/**
 * Holds responses per key until the test releases them, and records which keys
 * were requested.
 */
function createDataService() {
  const requestedKeys: string[] = []
  const heldKeys = new Set<string>()
  const pending = new Map<string, Array<(value?: string) => void>>()

  const server = createTestDataServer((key, response) => {
    requestedKeys.push(key)
    if (heldKeys.has(key)) {
      const callbacks = pending.get(key) ?? []
      callbacks.push((value) => response.resolve(value))
      pending.set(key, callbacks)
    } else {
      response.resolve()
    }
  })

  return {
    server,
    requestedKeys,
    hold(key: string) {
      heldKeys.add(key)
    },
    release(key: string, value?: string) {
      heldKeys.delete(key)
      pending.get(key)?.forEach((resolve) => resolve(value))
      pending.delete(key)
    },
    releaseAll() {
      heldKeys.clear()
      for (const callbacks of pending.values()) {
        callbacks.forEach((resolve) => resolve())
      }
      pending.clear()
    },
  }
}

const JOIN_LOG = 'joining pending cross-request invocation'
const LEADER_LOG = 'registering as cross-request invocation leader'

/** Returns the distinct cache function ids that `output` logs joins for. */
function getJoinedFunctionIds(output: string) {
  return new Set(
    Array.from(
      output.matchAll(new RegExp(`${JOIN_LOG} \\["([0-9a-f]+)"`, 'g')),
      (match) => match[1]
    )
  )
}

/**
 * Converts stored bytes to a string for comparison. Latin-1 maps each byte to
 * one character, so equal strings mean equal bytes, unlike UTF-8 decoding.
 */
function bytes(buffer: Buffer) {
  return buffer.toString('latin1')
}

describe('use-cache-joined-fill', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: { NEXT_PRIVATE_DEBUG_CACHE: '1' },
  })

  let dataService: ReturnType<typeof createDataService>
  let previewModeId: string

  beforeAll(async () => {
    dataService = createDataService()
    const port = await findPort()
    dataService.server.listen(port)
    next.env.TEST_DATA_SERVICE_URL = `http://localhost:${port}`
    await next.start()
    previewModeId = JSON.parse(
      await next.readFile('.next/prerender-manifest.json')
    ).preview.previewModeId
  })

  afterEach(() => {
    dataService.releaseAll()
  })

  afterAll(() => {
    dataService.releaseAll()
    dataService.server.close()
  })

  /** Starts an on-demand regeneration of `pathname`. */
  function regenerate(pathname: string, signal?: AbortSignal) {
    return next.fetch(pathname, {
      headers: { 'x-prerender-revalidate': previewModeId },
      signal,
    })
  }

  /**
   * Finds the most recently written `_full.segment.rsc` for `/p/<id>` anywhere
   * under `.next`. Regenerations may store their output in a different
   * directory than the build did.
   */
  async function findFullSegment(id: string) {
    const suffix = path.join('p', `${id}.segments`, '_full.segment.rsc')
    let newest: { file: string; mtimeMs: number } | undefined
    for (const entry of await readdir(path.join(next.testDir, '.next'), {
      recursive: true,
    })) {
      if (!entry.endsWith(suffix)) continue
      const file = path.join(next.testDir, '.next', entry)
      const { mtimeMs } = await stat(file)
      if (!newest || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs }
    }
    return newest
  }

  /**
   * Waits until the stored output of `/p/<id>` has been written at or after
   * `since` (a `Date.now()` timestamp), then reads its raw bytes.
   */
  async function readRewrittenOutput(id: string, since: number) {
    let found: { file: string; mtimeMs: number } | undefined
    await retry(async () => {
      found = await findFullSegment(id)
      expect(found?.mtimeMs).toBeGreaterThanOrEqual(since)
    })
    const basePath = path.dirname(found!.file).replace(/\.segments$/, '')
    // The page postpones (it reads cookies), so no complete page `.rsc` is
    // stored. Its RSC payload is `_full.segment.rsc` and the payload inlined
    // into the HTML.
    expect(existsSync(`${basePath}.rsc`)).toBe(false)
    return {
      fullSegment: await readFile(found!.file),
      html: await readFile(`${basePath}.html`),
    }
  }

  it('writes the same prerender output when a regeneration joins an in-flight fill', async () => {
    // Filler: regenerate /p/a on its own, so that it fills the shared
    // entries itself.
    let outputStart = next.cliOutput.length
    let since = Date.now()
    let res = await regenerate('/p/a')
    expect(res.status).toBe(200)
    const filled = await readRewrittenOutput('a', since)
    expect(next.cliOutput.slice(outputStart)).toContain(LEADER_LOG)
    expect(next.cliOutput.slice(outputStart)).not.toContain(JOIN_LOG)

    // Joiner: hold the shared fills, start them by regenerating /p/b, then
    // regenerate /p/a while they are still in flight, so that it joins them.
    dataService.hold('shared')
    const requestsBefore = dataService.requestedKeys.length
    const leader = regenerate('/p/b')
    await retry(() => {
      expect(dataService.requestedKeys.slice(requestsBefore)).toContain(
        'shared'
      )
    })
    outputStart = next.cliOutput.length
    since = Date.now()
    const joiner = regenerate('/p/a')
    // Wait until it has joined both shared fills, Header and Footer.
    await retry(() => {
      expect(getJoinedFunctionIds(next.cliOutput.slice(outputStart)).size).toBe(
        2
      )
    })
    dataService.release('shared')
    expect((await leader).status).toBe(200)
    res = await joiner
    expect(res.status).toBe(200)
    const joined = await readRewrittenOutput('a', since)

    expect(bytes(joined.fullSegment)).toBe(bytes(filled.fullSegment))
    expect(bytes(joined.html)).toBe(bytes(filled.html))
    expect(next.cliOutput.slice(outputStart)).not.toContain(
      'unhandledRejection'
    )
  })

  it('completes a regeneration that joined an in-flight fill that fails', async () => {
    const outputStart = next.cliOutput.length
    dataService.hold('error-shared')
    const requestsBefore = dataService.requestedKeys.length
    const leader = regenerate('/error/b')
    await retry(() => {
      expect(dataService.requestedKeys.slice(requestsBefore)).toContain(
        'error-shared'
      )
    })
    const joinerStart = next.cliOutput.length
    const joiner = regenerate('/error/a')
    await retry(() => {
      expect(next.cliOutput.slice(joinerStart)).toContain(JOIN_LOG)
    })
    dataService.release('error-shared', 'fail')

    // Both regenerations fail like a regeneration that fills the failing
    // entry itself, and neither hangs.
    expect((await leader).status).toBe(500)
    expect((await joiner).status).toBe(500)

    // The previously prerendered page is still served.
    const res = await next.fetch('/error/a')
    expect(res.status).toBe(200)
    expect(await res.text()).toMatch(/Page (<!-- -->)?a/)

    expect(next.cliOutput.slice(outputStart)).not.toContain(
      'unhandledRejection'
    )
  })

  it('completes the shared fill when a joined regeneration is aborted', async () => {
    const outputStart = next.cliOutput.length
    let since = Date.now()
    expect((await regenerate('/p/a')).status).toBe(200)
    const filled = await readRewrittenOutput('a', since)

    dataService.hold('shared')
    const requestsBefore = dataService.requestedKeys.length
    const leader = regenerate('/p/b')
    await retry(() => {
      expect(dataService.requestedKeys.slice(requestsBefore)).toContain(
        'shared'
      )
    })
    const joinerStart = next.cliOutput.length
    const controller = new AbortController()
    const joiner = regenerate('/p/a', controller.signal).catch(
      (error: unknown) => error
    )
    await retry(() => {
      expect(next.cliOutput.slice(joinerStart)).toContain(JOIN_LOG)
    })
    controller.abort()
    expect(await joiner).toMatchObject({ name: 'AbortError' })
    dataService.release('shared')

    expect((await leader).status).toBe(200)

    // A later regeneration of the aborted page completes and produces the
    // same output as before.
    since = Date.now()
    expect((await regenerate('/p/a')).status).toBe(200)
    const regenerated = await readRewrittenOutput('a', since)
    expect(bytes(regenerated.fullSegment)).toBe(bytes(filled.fullSegment))
    expect(bytes(regenerated.html)).toBe(bytes(filled.html))

    expect(next.cliOutput.slice(outputStart)).not.toContain(
      'unhandledRejection'
    )
  })
})
