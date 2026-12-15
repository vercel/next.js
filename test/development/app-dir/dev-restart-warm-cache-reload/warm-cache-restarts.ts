import { nextTestSetup } from 'e2e-utils'
import fs from 'fs/promises'
import type { BuildManifest } from 'next/dist/server/get-page-files'
import { retry, waitFor } from 'next-test-utils'
import path from 'path'
import type { Page, Request } from 'playwright'

// Regression test for a Turbopack dev reload loop: after restarting `next dev` on
// a warm persistent dev cache, the first HMR update for the client entry chunk
// list was `restart` on every new subscription, so the page full-reloaded
// forever. Reported in https://github.com/vercel/next.js/issues/100251 and
// https://github.com/vercel/next.js/issues/100267; the steps below are adapted
// from the public reproductions linked there.
//
// The loop was timing dependent and did not start on every restart, so the
// restart cycle is repeated. Each cycle exercises the steps known to reproduce
// it: a persisted session with client-side navigations, a restart with a
// different inlined `NEXT_PUBLIC_` value, and a route handler compiled before
// the page loads.

// Each worker runs three consecutive restarts against its own persistent cache.
// Keep all six trials and the full observation window after every restart.
export function runWarmCacheRestarts(cycles: readonly number[]) {
  const { next } = nextTestSetup({
    files: __dirname,
    forcedPort: 'random',
    env: {
      // Test directories are fresh, so a dirty git checkout must not disable
      // the persistent cache.
      TURBO_ENGINE_IGNORE_DIRTY: '1',
      // Persist quickly and even for tiny sessions.
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })

  /**
   * Latest modification time of a non-empty committed table in the Turbopack
   * dev cache, or 0 if there is none. Turbopack publishes CURRENT only after
   * the table contents are complete, so a new table alone isn't sufficient.
   */
  async function latestCommittedTableWrite(
    dir = path.join(next.testDir, '.next', 'dev', 'cache', 'turbopack')
  ): Promise<number> {
    // Walk the tree manually: `Dirent.parentPath` is missing on some of the
    // Node.js versions the tests run on.
    let latest = 0
    const entries = await fs
      .readdir(dir, { withFileTypes: true })
      .catch(() => [])
    const current = entries.find(
      (entry) => entry.isFile() && entry.name === 'CURRENT'
    )
    const committedSequence: number = current
      ? JSON.parse(await fs.readFile(path.join(dir, current.name), 'utf8'))
          .max_sequence_number
      : 0
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        latest = Math.max(latest, await latestCommittedTableWrite(entryPath))
      } else if (entry.isFile() && entry.name.endsWith('.sst')) {
        const sequence = Number(entry.name.slice(0, -4))
        if (!(sequence > 0 && sequence <= committedSequence)) continue
        const stat = await fs.stat(entryPath).catch(() => null)
        if (stat && stat.size > 0) {
          latest = Math.max(latest, stat.mtimeMs)
        }
      }
    }
    return latest
  }

  async function getEntryChunkLists(): Promise<string[]> {
    const {
      rootMainFiles,
      rootMainFilesTree,
      chunkLoadingGlobal = 'TURBOPACK',
    }: BuildManifest = await next.readJSON(
      path.join(next.distDir, 'server/app/page/build-manifest.json')
    )
    const sharedScripts = rootMainFiles.map(decodeURIComponent)
    const scripts = new Set([
      ...sharedScripts,
      ...(rootMainFilesTree?.['/page'] ?? []).map(decodeURIComponent),
    ])
    const registration = `(globalThis[${JSON.stringify(
      `${chunkLoadingGlobal}_CHUNK_LISTS`
    )}]`
    const entryChunkLists = (
      await Promise.all(
        Array.from(scripts, async (script) => {
          const source = await next.readFile(path.join(next.distDir, script))
          return source.startsWith(registration) &&
            source.includes('source: "entry"')
            ? script
            : null
        })
      )
    ).filter((script) => script !== null)

    // The shared bootstrap list is where the reload loop was triggered. The
    // route's list can finish with no updates even when the bootstrap restarts.
    expect(
      entryChunkLists.some((script) => sharedScripts.includes(script))
    ).toBe(true)
    expect(
      entryChunkLists.some((script) => !sharedScripts.includes(script))
    ).toBe(true)
    return entryChunkLists
  }

  it('loads the page once after each restart instead of reloading in a loop', async () => {
    for (const cycle of cycles) {
      // Build up the cached session: a full load, client-side navigations,
      // then another full load.
      const sessionStart = Date.now()
      const session = await next.browser('/')
      try {
        // Wait for hydration, so the links below navigate client-side.
        await session.elementByCss('#counter').click()
        await retry(async () => {
          expect(await session.elementByCss('#counter').text()).toMatch(/: 1$/)
        })
        await session.eval('window.__clientSession = true')
        await session.elementByCss('#to-other').click()
        await session.waitForElementByCss('#other')
        await session.elementByCss('#to-third').click()
        await session.waitForElementByCss('#third')
        expect(await session.eval('window.__clientSession')).toBe(true)
        await session.get(next.url + '/')
        await session.waitForElementByCss('#home')
      } finally {
        await session.close()
      }

      // Wait for an idle snapshot to commit a table from this session before
      // stopping the server.
      await retry(
        async () => {
          const latest = await latestCommittedTableWrite()
          expect(latest).toBeGreaterThan(sessionStart)
        },
        15_000,
        250
      )
      await next.stop('SIGTERM')
      await next.start({
        env: {
          NEXT_PUBLIC_RESTART_VALUE: `restart-${cycle}`,
          NODE_OPTIONS:
            `${process.env.NODE_OPTIONS ?? ''} --require ./observe-hmr.cjs`.trim(),
        },
      })

      // A route handler is compiled by the restarted server first.
      const ping = await next.fetch('/api/ping')
      expect(await ping.text()).toBe('pong')

      const documentRequests: string[] = []
      const subscribedChunks = new Set<string>()
      const browser = await next.browser('/', {
        beforePageLoad(page: Page) {
          page.on('request', (request: Request) => {
            if (
              request.resourceType() === 'document' &&
              request.frame() === page.mainFrame()
            ) {
              documentRequests.push(request.url())
            }
          })
          page.on('websocket', (socket) => {
            if (new URL(socket.url()).pathname !== '/_next/hmr') return
            socket.on('framesent', ({ payload }) => {
              const message = JSON.parse(String(payload))
              if (message.type === 'turbopack-subscribe') {
                subscribedChunks.add(message.path)
              }
            })
          })
        },
      })
      try {
        // The page connected to the restarted server's HMR endpoint.
        await retry(async () => {
          const frames = await browser.websocketFrames()
          expect(
            frames.some(({ payload }) =>
              String(payload).includes('turbopack-connected')
            )
          ).toBe(true)
        })
        const observeUntil = performance.now() + 8_000

        // The HMR greeting precedes the native subscriptions. Wait for the
        // browser to subscribe to each entry list and for each initial update.
        // The server normally consumes an issues-only update without emitting
        // a WebSocket frame, so the fixture preload observes that result.
        const entryChunkLists = await getEntryChunkLists()
        const initialUpdates = await retry(
          () => {
            expect([...subscribedChunks]).toEqual(
              expect.arrayContaining(entryChunkLists)
            )
            const updates = new Map<string, string>()
            for (const [, data] of next.cliOutput.matchAll(
              /\[warm-cache-hmr\] (.+)\n/g
            )) {
              const { chunk, type }: { chunk: string; type: string } =
                JSON.parse(data)
              if (!updates.has(chunk)) updates.set(chunk, type)
            }
            expect([...updates.keys()]).toEqual(
              expect.arrayContaining(entryChunkLists)
            )
            return entryChunkLists.map((chunk) => ({
              chunk,
              type: updates.get(chunk),
            }))
          },
          15_000,
          100
        )

        // A native restart fails even if its browser frame is still in flight.
        expect(
          initialUpdates.filter(
            ({ type }) => type !== 'issues' && type !== 'partial'
          )
        ).toEqual([])

        // Observe for eight seconds after the HMR greeting, including at
        // least 1.5 seconds after the initial updates to catch delayed reloads.
        await waitFor(Math.max(1_500, observeUntil - performance.now()))

        // A looping page reloads many times per second. A healthy page only
        // has its initial document request.
        expect({ cycle, documentRequests: documentRequests.length }).toEqual({
          cycle,
          documentRequests: 1,
        })
        const restartFrames = (await browser.websocketFrames()).filter(
          ({ payload }) => String(payload).includes('"type":"restart"')
        )
        expect({ cycle, restartFrames: restartFrames.length }).toEqual({
          cycle,
          restartFrames: 0,
        })
        // The page renders the restarted server's inlined value.
        expect(await browser.elementByCss('#counter').text()).toContain(
          `restart-${cycle}`
        )
      } finally {
        await browser.close()
      }
    }
  })
}
