import { nextTestSetup } from 'e2e-utils'
import fs from 'fs/promises'
import path from 'path'

// Simulate a non-CI (local) environment by clearing the common CI signals.
export const NON_CI_ENV = {
  CI: '',
  CONTINUOUS_INTEGRATION: '',
  BUILD_NUMBER: '',
  RUN_ID: '',
  GITHUB_ACTIONS: '',
  NOW_BUILDER: '',
  // Persist even a tiny snapshot so the assertion doesn't depend on the
  // minimum-compilation-time threshold.
  TURBO_ENGINE_IGNORE_DIRTY: '1',
  TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
}

export function setupBuildCacheDefaultTest(files: string) {
  const { next } = nextTestSetup({
    files,
    skipStart: true,
  })

  function cachePath() {
    return path.join(next.testDir, '.next', 'cache', 'turbopack')
  }

  async function getCacheSize(): Promise<number> {
    let entries
    try {
      entries = await fs.readdir(cachePath(), {
        recursive: true,
        withFileTypes: true,
      })
    } catch {
      // Directory doesn't exist -> nothing was cached.
      return 0
    }
    let totalSize = 0
    for (const entry of entries) {
      if (entry.isFile()) {
        const filePath = path.join(entry.parentPath ?? entry.path, entry.name)
        totalSize += (await fs.stat(filePath)).size
      }
    }
    return totalSize
  }

  async function cleanBuildOutput() {
    await fs.rm(path.join(next.testDir, '.next'), {
      recursive: true,
      force: true,
    })
  }

  // The shared fixture's next.config.js sets the flag explicitly from
  // `ENABLE_CACHING`; overwrite it so we exercise the *default* instead.
  async function setConfig(experimental: Record<string, unknown> = {}) {
    await next.patchFile(
      'next.config.js',
      `module.exports = ${JSON.stringify({ experimental }, null, 2)}`
    )
  }

  afterEach(async () => {
    await setConfig()
  })

  return { next, getCacheSize, cleanBuildOutput, setConfig }
}
