import { isNextDev, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { promises as fs } from 'fs'
import { dirname, join, relative } from 'path'
import { setupNativeGoRouteTest } from '../native-route-go-utils'

if (isNextDev) {
  // Vercel provisions Go only when the adapter is enabled.
  // @force-gate turbopack && (!vercel || adapter)
  describe('native-route-go', () => {
    const { next, lifecyclePid, nativePids } = setupNativeGoRouteTest(__dirname)

    it.each(['delete', 'rename', 'replace'])(
      'retires the Go worker after route %s',
      async (change) => {
        const path = 'app/lifecycle/route.go'
        const source = await next.readFile(path)
        const pid = await lifecyclePid()
        const outputStart = next.cliOutput.length
        try {
          if (change === 'replace') {
            await next.patchFile(
              'app/lifecycle/route.ts',
              'export function GET() { return new Response("javascript") }'
            )
          }
          if (change === 'rename') {
            await next.renameFolder('app/lifecycle', 'app/lifecycle-renamed')
          } else {
            await next.deleteFile(path)
          }
          await retry(async () => {
            expect(() => process.kill(pid, 0)).toThrow()
          }, 30_000)
          if (change === 'replace') {
            await retry(async () => {
              expect(await next.render('/lifecycle')).toBe('javascript')
            }, 30_000)
          }
          // A Go endpoint whose route.go is gone must stop publishing output;
          // otherwise it races the replacement for the shared manifests.
          expect(next.cliOutput.slice(outputStart)).not.toContain(
            'conflicting effects for the same key'
          )
        } finally {
          if (change === 'rename') {
            await next.renameFolder('app/lifecycle-renamed', 'app/lifecycle')
          } else {
            if (change === 'replace')
              await next.deleteFile('app/lifecycle/route.ts')
            await next.patchFile(path, source)
          }
        }
      }
    )
    it('drains an active request when its Go route is removed', async () => {
      const path = 'app/lifecycle/route.go'
      const source = await next.readFile(path)
      const controller = new AbortController()
      const outputStart = next.cliOutput.length
      try {
        await lifecyclePid()
        const response = await next.fetch('/lifecycle?stream=1', {
          // Compression can buffer this deliberately unfinished JSON response.
          headers: { 'accept-encoding': 'identity' },
          signal: controller.signal,
        })
        const reader = response.body.getReader()
        let line = ''
        while (!line.includes('\n')) {
          const { value, done } = await reader.read()
          expect(done).toBe(false)
          line += new TextDecoder().decode(value)
        }
        const { pid } = JSON.parse(line)
        nativePids.add(pid)
        await next.deleteFile(path)
        await retry(async () => {
          expect((await next.fetch('/lifecycle')).status).toBe(404)
        }, 30_000)
        expect(() => process.kill(pid, 0)).not.toThrow()
        controller.abort()
        await reader.cancel().catch(() => {})
        await retry(async () => {
          expect(() => process.kill(pid, 0)).toThrow()
        }, 30_000)
        expect(next.cliOutput.slice(outputStart)).not.toContain(
          'conflicting effects for the same key'
        )
      } finally {
        controller.abort()
        await next.patchFile(path, source)
      }
    })
    // Creating symlinks may require elevated privileges on Windows.
    if (process.platform !== 'win32') {
      it('serves a Go route that becomes a symlink and recovers', async () => {
        const path = 'app/lifecycle/route.go'
        const target = 'internal/lifecycle-link/route.go'
        const source = await next.readFile(path)
        const pid = await lifecyclePid()
        const outputStart = next.cliOutput.length
        try {
          await next.patchFile(
            target,
            source.replace(
              'map[string]int{"pid": os.Getpid()}',
              'map[string]any{"linked": true, "pid": os.Getpid()}'
            )
          )
          await next.deleteFile(path)
          await fs.symlink(
            relative(
              dirname(join(next.testDir, path)),
              join(next.testDir, target)
            ),
            join(next.testDir, path)
          )
          // Route discovery resolves the link and builds the target's handler, while
          // the endpoint for the original path stops publishing output.
          await retry(async () => {
            const response = await next.fetch('/lifecycle')
            expect(response.status).toBe(200)
            const body = await response.json()
            nativePids.add(body.pid)
            expect(body).toEqual({ linked: true, pid: expect.any(Number) })
            expect(body.pid).not.toBe(pid)
          }, 30_000)
          expect(next.cliOutput.slice(outputStart)).not.toContain(
            'conflicting effects for the same key'
          )
        } finally {
          await next.deleteFile(path)
          await next.deleteFile('internal/lifecycle-link')
          await next.patchFile(path, source)
        }
        await retry(async () => {
          const response = await next.fetch('/lifecycle')
          expect(response.status).toBe(200)
          const body = await response.json()
          nativePids.add(body.pid)
          expect(body).toEqual({ pid: expect.any(Number) })
        }, 30_000)
      })
    }
    it('discovers route additions, removals and renames', async () => {
      const source = await next.readFile('app/catch/[...slug]/route.go')
      await next.patchFile('app/added/route.go', source)
      // A request issued before discovery can compile the 404 page first.
      await retry(async () => {
        expect((await next.fetch('/added')).status).toBe(200)
      }, 30_000)
      await next.renameFolder('app/added', 'app/renamed')
      await retry(async () => {
        expect((await next.fetch('/added')).status).toBe(404)
        expect((await next.fetch('/renamed')).status).toBe(200)
      }, 30_000)
      await next.deleteFile('app/renamed/route.go')
      await retry(async () => {
        expect((await next.fetch('/renamed')).status).toBe(404)
      }, 30_000)
    })
  })
}

// This suite moves source directories and starts a local server.
// @force-gate turbopack && !deploy
describe('native-route-go in src/app', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: { WATCHPACK_POLLING: '50' },
  })
  beforeAll(async () => {
    await fs.mkdir(join(next.testDir, 'src'))
    await next.renameFolder('app', 'src/app')
    await next.renameFolder('pages', 'src/pages')
    await next.renameFile('proxy.ts', 'src/proxy.ts')
    const helper = 'src/app/(group)/native/[id]/helper.go'
    await next.patchFile(
      helper,
      (await next.readFile(helper)).replace(
        'example.com/native-route/app/internal/visibility',
        'example.com/native-route/src/app/internal/visibility'
      )
    )
    await next.start()
  })
  it('discovers grouped native handlers below src/app', async () => {
    await retry(async () => {
      const response = await next.fetch('/native/source')
      expect(response.status).toBe(201)
      expect(await response.json()).toMatchObject({
        id: 'source',
        sibling: 'sibling-v1',
        proxy: '1',
      })
    }, 30_000)
  })
})
