import { FileRef, nextTestSetup } from 'e2e-utils'
import { listClientChunks } from 'next-test-utils'
import { recursiveReadDir } from 'next/dist/lib/recursive-readdir'
import { join, relative } from 'path'

export function setupChunkingTest() {
  const { next } = nextTestSetup({
    files: {
      app: new FileRef(join(__dirname, 'app')),
      components: new FileRef(join(__dirname, 'components')),
      'next.config.js': new FileRef(join(__dirname, 'next.config.js')),
    },
    skipStart: true,
  })

  async function build(turbopackChunking: object | undefined) {
    const experimental = { turbopackChunking }
    await next.patchFile(
      'next.config.js',
      `module.exports = ${JSON.stringify({ experimental }, null, 2)}`
    )
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).toBe(0)
    return cliOutput
  }

  async function buildWith(turbopackChunking: object | undefined) {
    const cliOutput = await build(turbopackChunking)
    const distDir = join(next.testDir, '.next')
    const clientChunks = (await listClientChunks(distDir)).filter(
      (name) => name.includes('chunks') && name.endsWith('.js')
    )
    const serverChunks = await listServerChunks()
    return { clientChunks, serverChunks, cliOutput }
  }

  // Lists the Node.js server JS chunks of the last build. The configurable
  // server minimum and merge thresholds don't apply to edge chunks.
  async function listServerChunks() {
    const serverDir = join(next.testDir, '.next', 'server')
    return (await recursiveReadDir(serverDir, { relativePathnames: false }))
      .map((f) => relative(serverDir, f).replace(/\\/g, '/'))
      .filter((name) => name.startsWith('chunks/') && name.endsWith('.js'))
  }

  return { next, build, buildWith, listServerChunks }
}

// Force the chunker to merge as much as possible into as few chunks as
// possible. `maxChunkSize` is disabled, since it must be at least 3 times
// `minChunkSize`.
export const mergeAll = {
  minChunkSize: 100_000_000,
  maxMergeChunkSize: 100_000_000,
  maxChunkCountPerGroup: 1,
  maxChunkSize: 0,
}

// Server-side equivalent of `mergeAll`, with the maximum disabled so the
// large minimum doesn't raise it or produce a normalization warning.
export const serverMergeAll = {
  minServerChunkSize: 100_000_000,
  maxMergeServerChunkSize: 100_000_000,
  maxServerChunkSize: 0,
}

// Merge as much as possible, but never into client chunks bigger than a small maximum size, and
// split chunks bigger than that.
export const mergeAllWithMaxChunkSize = {
  ...mergeAll,
  minChunkSize: 5_000,
  maxMergeChunkSize: 20_000,
  maxChunkSize: 20_000,
}

// Merge everything on the client, but split server chunks bigger than a small maximum size.
// The default Node.js server merge threshold is 40 KB, so use a matching maximum.
export const mergeAllWithMaxServerChunkSize = {
  ...mergeAll,
  maxServerChunkSize: 40_000,
}
