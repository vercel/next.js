#!/usr/bin/env node
// Measures how much JavaScript each page downloads when every dynamic import on it runs.
//
// Starts `next start` on the current build (`.next`), bound to 127.0.0.1 on a port picked by the OS
// (or `--port`), and reads the URL it reports. Loads
// every `--every`th page in headless Chromium, each in a fresh browser context, and waits until no
// new lazy component has mounted for `--idle` ms. Then records the number and decoded
// (uncompressed) size of the JavaScript files fetched from `/_next/static/`. Prints a summary and,
// with `--json <file>`, writes the per-page results. Exits with an error when a page doesn't
// settle within `--timeout` ms, a page or static JS response has an HTTP error status, or a response
// can't be read, without printing a summary or writing the JSON file. Stops the server when it
// exits, including on SIGINT and SIGTERM.
//
// Usage: node scripts/measure-downloads.mjs [--every 20] [--idle 1500] [--timeout 60000]
//          [--port 0] [--json results.json]

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createRequire } from 'node:module'

const { values } = parseArgs({
  options: {
    every: { type: 'string', default: '20' },
    idle: { type: 'string', default: '1500' },
    timeout: { type: 'string', default: '60000' },
    port: { type: 'string', default: '0' },
    json: { type: 'string' },
  },
})

function int(name, min) {
  const value = Number(values[name])
  if (!Number.isInteger(value) || value < min) {
    console.error(`--${name} must be an integer >= ${min}`)
    process.exit(1)
  }
  return value
}
const EVERY = int('every', 1)
const IDLE = int('idle', 100)
const TIMEOUT = int('timeout', 1000)
const PORT_ARG = int('port', 0)

const ROOT = path.resolve(import.meta.dirname, '..')
const require = createRequire(path.join(ROOT, '../../package.json'))
const { chromium } = require('playwright')

if (!fs.existsSync(path.join(ROOT, '.next/BUILD_ID'))) {
  console.error('No production build found. Run `next build` first.')
  process.exit(1)
}
const pages = fs
  .readdirSync(path.join(ROOT, 'app'))
  .filter((name) => /^p\d+$/.test(name))
  .map((name) => Number(name.slice(1)))
  .sort((a, b) => a - b)
  .filter((k) => k % EVERY === 0)
if (pages.length === 0) {
  console.error('No pages selected. Run `node scripts/generate.mjs` first.')
  process.exit(1)
}

const server = spawn(
  process.execPath,
  [
    path.join(ROOT, 'node_modules/next/dist/bin/next'),
    'start',
    '-H',
    '127.0.0.1',
    '-p',
    String(PORT_ARG),
  ],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true }
)
let serverLog = ''
let serverExited = false
server.stdout.on('data', (d) => (serverLog += d))
server.stderr.on('data', (d) => (serverLog += d))
server.on('exit', () => (serverExited = true))

// `next start` runs in its own process group, so stop the whole group whenever this script exits,
// including when it is interrupted. Windows has no process groups, so kill the process tree there.
function stopServer() {
  if (serverExited) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], {
      stdio: 'ignore',
    })
    return
  }
  try {
    process.kill(-server.pid)
  } catch (err) {
    if (err.code !== 'ESRCH') throw err
  }
}
process.on('exit', stopServer)
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]) {
  process.on(signal, () => {
    stopServer()
    process.exit(code)
  })
}

// Waits until our own `next start` reports that it is ready, and returns the URL it printed.
async function waitForServer() {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (serverExited) {
      throw new Error(`next start exited:\n${serverLog}`)
    }
    // eslint-disable-next-line no-control-regex -- strips ANSI colors from the log
    const log = serverLog.replace(/\x1b\[[0-9;]*m/g, '')
    const local = /Local:\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(log)
    if (local && log.includes('Ready in')) return local[1]
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`next start did not come up:\n${serverLog}`)
}

const results = []
let failed = false
try {
  const origin = await waitForServer()
  const browser = await chromium.launch()
  try {
    for (const k of pages) {
      const context = await browser.newContext()
      const page = await context.newPage()
      const files = new Map()
      // Static JS requests that have started but whose body hasn't been read (or failed) yet.
      let inFlight = 0
      let failedReads = 0
      let failedRequests = 0
      // Static JS responses with an HTTP error status.
      let errorResponses = 0
      const isStaticJs = (url) => {
        const { pathname } = new URL(url)
        return pathname.startsWith('/_next/static/') && pathname.endsWith('.js')
      }
      page.on('request', (request) => {
        if (isStaticJs(request.url())) inFlight++
      })
      page.on('requestfailed', (request) => {
        failedRequests++
        if (isStaticJs(request.url())) inFlight--
      })
      page.on('response', (response) => {
        if (!isStaticJs(response.url())) return
        const { pathname } = new URL(response.url())
        if (!response.ok()) errorResponses++
        response.body().then(
          (body) => {
            files.set(pathname, body.length)
            inFlight--
          },
          () => {
            failedReads++
            inFlight--
          }
        )
      })
      const navigation = await page.goto(`${origin}/p${k}`, {
        waitUntil: 'load',
      })
      const status = navigation ? navigation.status() : null
      // Wait until the number of mounted lazy components hasn't changed for `IDLE` ms and no
      // static JS request is in flight.
      const deadline = Date.now() + TIMEOUT
      let last = -1
      let stableSince = Date.now()
      let timedOut = false
      for (;;) {
        const count = await page.locator('[data-lazy-loaded]').count()
        if (count !== last || inFlight > 0) {
          last = count
          stableSince = Date.now()
        } else if (Date.now() - stableSince > IDLE) {
          break
        }
        if (Date.now() > deadline) {
          timedOut = true
          break
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      const pendingReads = inFlight
      const distinct = await page.evaluate(
        () =>
          new Set(
            [...document.querySelectorAll('[data-lazy-loaded]')].map((e) =>
              e.getAttribute('data-lazy-loaded')
            )
          ).size
      )
      const result = {
        page: `p${k}`,
        status,
        jsFiles: files.size,
        jsBytes: [...files.values()].reduce((a, b) => a + b, 0),
        mounted: last,
        distinctLazy: distinct,
        failedReads,
        pendingReads,
        failedRequests,
        errorResponses,
        timedOut,
      }
      if (
        !navigation?.ok() ||
        timedOut ||
        failedReads ||
        pendingReads ||
        failedRequests ||
        errorResponses
      ) {
        failed = true
        console.error(`incomplete measurement: ${JSON.stringify(result)}`)
      }
      results.push(result)
      await context.close()
    }
  } finally {
    await browser.close()
  }
} finally {
  stopServer()
}

// An incomplete measurement would skew the averages, so publish no results at all.
if (failed) {
  console.error('Some measurements were incomplete; not reporting results.')
  process.exit(1)
}

const sum = (key) => results.reduce((a, r) => a + r[key], 0)
const summary = {
  pages: results.length,
  meanJsFiles: sum('jsFiles') / results.length,
  meanJsKiB: sum('jsBytes') / results.length / 1024,
  meanDistinctLazy: sum('distinctLazy') / results.length,
}
console.log(JSON.stringify(summary))
if (values.json)
  fs.writeFileSync(values.json, JSON.stringify({ summary, results }, null, 2))
