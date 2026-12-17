import fs from 'node:fs'
import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'

// A 'use cache: remote' entry is written by one server process and read by a
// fresh process using the same build output, as happens with a remote cache
// shared between instances. The cached function references a client component
// only through a dynamic import, so on a cache hit nothing has loaded the chunk
// of its client reference proxy before the cached payload is decoded.
//
// This lives in test/production because it needs to restart `next start`
// against a cache handler that persists to disk.
describe('use-cache-remote-async-client-reference', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  beforeAll(async () => {
    fs.rmSync(path.join(next.testDir, '.remote-cache'), {
      recursive: true,
      force: true,
    })
    await next.build()
  })

  afterAll(() => next.stop())

  it('decodes a remote cache entry written by another process', async () => {
    // Instance 1: cache miss, fills the entry.
    await next.start({ skipBuild: true })
    const first = await next.render$('/')
    const cachedText = first('#client').text()
    expect(cachedText).toMatch(/^cached at \d+$/)
    expect(next.cliOutput).toContain('FileCacheHandler::set')

    // Instance 2: same build output, new process, cache hit.
    await next.stop()
    await next.start({ skipBuild: true })
    const second = await next.render$('/')
    expect(second('#client').text()).toBe(cachedText)

    // `next.start()` resets `next.cliOutput`, so this only covers instance 2.
    expect(next.cliOutput).toContain('FileCacheHandler::get hit')
    expect(next.cliOutput).not.toContain('module factory is not available')
  })
})
