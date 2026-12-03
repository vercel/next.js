import fs from 'node:fs/promises'
import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'

// `turbopack.debugIds` is a Turbopack-only option. This test inspects the
// emitted build output, which is specific to the local CLI.
// Edge Runtime is not supported with Cache Components.
// @force-gate turbopack && !cacheComponents
describe('turbopack-debug-ids', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function readChunks(dir: string, exclude: string[] = []) {
    const absoluteDir = path.join(next.testDir, dir)
    const filenames = await fs.readdir(absoluteDir, { recursive: true })
    return Promise.all(
      filenames
        .filter(
          (filename) =>
            filename.endsWith('.js') &&
            !exclude.includes(path.basename(filename))
        )
        .map((filename) =>
          fs.readFile(path.join(absoluteDir, filename), 'utf8')
        )
    )
  }

  it('should add debug IDs to Node.js server chunks', async () => {
    // The Node.js runtime chunk is emitted without a debug ID.
    const chunks = await readChunks('.next/server/chunks', [
      '[turbopack]_runtime.js',
    ])
    expect(chunks.length).toBeGreaterThan(0)
    for (const chunk of chunks) {
      expect(chunk).toMatch(/\/\/# debugId=[0-9a-f-]+/)
    }
  })

  it('should add debug IDs to Edge server chunks', async () => {
    const chunks = await readChunks('.next/server/edge/chunks')
    expect(chunks.length).toBeGreaterThan(0)
    for (const chunk of chunks) {
      expect(chunk).toMatch(/\/\/# debugId=[0-9a-f-]+/)
    }
  })

  it('should serve the edge route', async () => {
    const res = await next.fetch('/edge')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('hello from edge')
  })
})
