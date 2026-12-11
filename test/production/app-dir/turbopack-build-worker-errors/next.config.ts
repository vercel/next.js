import fs from 'fs'
import path from 'path'
import type { NextConfig } from 'next'

const buildWorkerPidFile = path.join(__dirname, '.build-worker-pid')

/**
 * Kills the build worker while no call of the main process is running:
 * `onBeforeDeferredEntries` runs in the main process while the build worker
 * waits for it. The fixture's loader wrote the build worker's pid.
 */
async function killBuildWorker() {
  const pid = Number(fs.readFileSync(buildWorkerPidFile, 'utf8'))
  process.kill(pid, 'SIGKILL')
  // Wait until the main process has noticed the exit (it reaps the process).
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`The build worker (pid ${pid}) didn't exit`)
}

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      '*.crash': {
        loaders: ['./crash-loader.js'],
        as: '*.js',
      },
    },
  },
  experimental: {
    turbopackBuildWorker: true,
    // The loader runs in a Node.js process started by Turbopack, i.e. by the
    // build worker, which is the process it kills (see `crash-loader.js`).
    turbopackPluginRuntimeStrategy: 'childProcesses',
    ...(process.env.TEST_KILL_BUILD_WORKER_BETWEEN_CALLS
      ? {
          deferredEntries: ['/deferred'],
          onBeforeDeferredEntries: killBuildWorker,
        }
      : {}),
  },
}

export default nextConfig
