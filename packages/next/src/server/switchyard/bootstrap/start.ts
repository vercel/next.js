import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { randomBytes } from 'crypto'
import readline from 'readline'
import type { Readable } from 'stream'
import setupDebug from 'next/dist/compiled/debug'
import * as Log from '../../../build/output/log'
import {
  startServer,
  type StartServerOptions,
  type StartServerResult,
} from '../../lib/start-server'
import { findSwitchyardBinary } from './binary'
import type {
  NativeRouteManager,
  NativeRouteWorkerEvent,
} from '../../lib/native-route.external'
import { lookupRouteDefinition } from '../../lib/router-utils/read-build-output'
import { writeTable } from '../contracts/table.generated'
import type {
  collectSwitchyardRouteTable,
  SwitchyardRouteTable,
} from '../router/table'
import { SWITCHYARD_ENV, SWITCHYARD_TOKEN_ENV } from './env'
import { formatHostname } from '../../lib/format-hostname'
import { printAndExit } from '../../lib/utils'

// DEBUG=next:switchyard shows what Node tells Switchyard: whether it may
// route route.go requests directly (or why not), and each worker.
const debug = setupDebug('next:switchyard')

/**
 * `next start` with __NEXT_EXPERIMENTAL_SWITCHYARD=1: a Go process
 * owns the public port. Node handles requests on a private loopback port
 * until Switchyard can send them directly to a running Go worker.
 *
 *   client ──► switchyard :3000 ──► Node 127.0.0.1:<OS-chosen>
 *
 * Node is the parent. Switchyard exits when Node closes its stdin, and Node
 * exits 1 if Switchyard dies.
 */
export function isSwitchyardEnabled(): boolean {
  return process.env[SWITCHYARD_ENV] === '1'
}

export async function startSwitchyard(
  options: StartServerOptions,
  standaloneDir?: string
): Promise<StartServerResult> {
  const binary = findSwitchyardBinary({
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    exists: fs.existsSync,
    standaloneDir,
  })
  if ('error' in binary) {
    return printAndExit(binary.error, 1)
  }
  // Start the Node server, on a private loopback port instead of the public
  // one. Once it listens, startServer calls beforeStartLog below, which starts
  // Switchyard on the public port.
  const token = randomBytes(32).toString('hex')
  return startServer({
    ...options,
    hostname: '127.0.0.1',
    port: 0,
    // The OS could hand Node the public port when it is in its ephemeral
    // range; Node then binds again so Switchyard can take it.
    avoidPort: options.port,
    // Switchyard owns client keep-alive; the Node server keeps Node's
    // default.
    keepAliveTimeout: undefined,
    switchyardToken: token,
    // Start Switchyard: it takes the public port and forwards to
    // the Node server above.
    beforeStartLog: async (privateServer) => {
      const front = await spawnSwitchyard(binary.path, {
        hostname: options.hostname,
        port: options.port,
        privatePort: privateServer.port,
        token,
        maxHeaderBytes: privateServer.maxHeaderSize,
        // Every value Switchyard uses comes from Node, so it has no defaults
        // of its own: client keep-alive as without Switchyard (--keepAliveTimeout
        // or Node's), Node's header and request timeouts, and a pool idle time
        // a second below Node's keep-alive, so Switchyard never sends a request
        // on a connection Node is closing.
        // Node ignores --keepAliveTimeout 0 and keeps its own value, so 0
        // falls back here too.
        idleTimeoutMs:
          options.keepAliveTimeout || privateServer.keepAliveTimeout,
        headerTimeoutMs: privateServer.headersTimeout,
        requestTimeoutMs: privateServer.requestTimeout,
        upstreamIdleMs: privateServer.keepAliveTimeout - 1000,
      })

      let workers: NativeRouteManager | undefined
      return {
        hostname: options.hostname,
        port: front.port,
        startRoutes(app) {
          const { collectSwitchyardRouteTable } =
            require('../router/table') as typeof import('../router/table')
          const table = collectSwitchyardRouteTable(app)
          debug(
            'route table: %s',
            'reason' in table
              ? `every request goes to Node (${table.reason})`
              : `${Object.keys(table.goExact).length + table.dynamic.filter((route) => route.go).length} route.go routes, ${table.files.reduce((count, folder) => count + Object.keys(folder.entries).length, 0)} files`
          )
          front.send({ event: 'table', table: writeTable(table) })
          // A standalone app without route.go files omits the worker runtime,
          // even if goRoutes is enabled. Load it on the first invocation.
          return {
            invoke(...args) {
              if (!workers) {
                const { NativeRouteManager } =
                  require('../../lib/native-route.external') as typeof import('../../lib/native-route.external')
                const distDir = path.join(
                  path.resolve(app.dir),
                  app.config.distDir
                )
                const pages = directPages(app, table, distDir)
                workers = new NativeRouteManager(
                  distDir,
                  false,
                  'reason' in table
                    ? undefined
                    : (event) => {
                        debug(
                          'route.go worker %s: %s',
                          event.event,
                          event.address
                        )
                        front.send(event)
                      },
                  pages
                )
              }
              return workers.invoke(...args)
            },
          }
        },
        async close(closeNode) {
          // A request accepted by Switchyard can still need a new connection
          // to Node. Both listeners must drain before the route.go workers stop.
          await front.close()
          await closeNode()
          await workers?.close()
        },
      }
    },
  })
}

type RouteTableInput = Parameters<typeof collectSwitchyardRouteTable>[0]

// The route.go routes Switchyard can send to a worker. One executable can hold
// several, so the worker manager announces all of them when it starts it.
function directPages(
  { build }: RouteTableInput,
  table: SwitchyardRouteTable,
  distDir: string
) {
  if ('reason' in table) return undefined
  const direct = new Set(Object.values(table.goExact))
  for (const route of table.dynamic) {
    if (route.go) direct.add(route.go)
  }
  const serverDir = path.join(distDir, 'server')
  return Array.from(build.appFiles).flatMap((pathname) => {
    const route = lookupRouteDefinition(
      build.routeDefinitions,
      'appFile',
      pathname,
      undefined
    )
    if (!route || !direct.has(route.page)) return []
    // With forward slashes, as a request names the entry on Windows too.
    const entry = path
      .relative(serverDir, route.filename)
      .split(path.sep)
      .join('/')
    return [{ page: route.page, pathname, entry }]
  })
}

type SwitchyardProcess = {
  port: number
  close: () => Promise<void>
  send: (
    message:
      | NativeRouteWorkerEvent
      | { event: 'table'; table: ReturnType<typeof writeTable> }
  ) => void
}

function spawnSwitchyard(
  binary: string,
  options: {
    hostname: string | undefined
    port: number
    privatePort: number
    token: string
    maxHeaderBytes: number
    idleTimeoutMs: number
    headerTimeoutMs: number
    requestTimeoutMs: number
    upstreamIdleMs: number
  }
) {
  const listen = `${options.hostname ? formatHostname(options.hostname) : ''}:${options.port}`
  const switchyard = spawn(
    binary,
    [
      '--listen',
      listen,
      '--upstream',
      `127.0.0.1:${options.privatePort}`,
      '--idle-timeout-ms',
      String(options.idleTimeoutMs),
      '--header-timeout-ms',
      String(options.headerTimeoutMs),
      '--request-timeout-ms',
      String(options.requestTimeoutMs),
      '--upstream-idle-ms',
      String(options.upstreamIdleMs),
      '--max-header-bytes',
      String(options.maxHeaderBytes),
      ...(debug.enabled ? ['--debug'] : []),
    ],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, [SWITCHYARD_TOKEN_ENV]: options.token },
      // Its own process group: Ctrl+C reaches only Node, whose shutdown then
      // closes Switchyard's stdin. Signals always go through Node's handlers,
      // including NEXT_MANUAL_SIG_HANDLE ones.
      detached: true,
    }
  )
  // Writes fail with EPIPE once Switchyard has exited; its exit is handled below.
  switchyard.stdin.on('error', () => {})

  const exited = new Promise<void>((resolve) =>
    switchyard.once('exit', () => resolve())
  )
  let closing = false
  const close = () => {
    closing = true
    switchyard.stdin.end()
    return exited
  }
  // Control messages to Switchyard, one JSON object per line on its stdin
  // (src/server/switchyard/contracts/messages.go): the route table once the
  // router has loaded, then each route.go worker as Node starts or retires it.
  const send: SwitchyardProcess['send'] = (message) => {
    if (!closing) switchyard.stdin.write(JSON.stringify(message) + '\n')
  }
  return new Promise<SwitchyardProcess>((resolve, reject) => {
    let ready = false
    switchyard.once('error', (err) => {
      if (!ready) reject(err)
    })
    switchyard.once('exit', (code, signal) => {
      if (!ready) {
        reject(
          new Error(
            `switchyard exited before it was ready (${describeExit(code, signal)})`
          )
        )
      } else if (!closing) {
        Log.error(
          `switchyard exited unexpectedly (${describeExit(code, signal)})`
        )
        process.exit(1)
      }
    })
    readSwitchyardStdout(switchyard.stdout, (port) => {
      ready = true
      resolve({ port, close, send })
    })
  })
}

/** Calls `onReady` with the port in `NEXT_SWITCHYARD_READY <port>`, and passes any other line on. */
function readSwitchyardStdout(
  stdout: Readable,
  onReady: (port: number) => void
) {
  const lines = readline.createInterface({ input: stdout })
  lines.on('line', (line) => {
    const match = /^NEXT_SWITCHYARD_READY (\d+)$/.exec(line)
    if (match) {
      onReady(Number(match[1]))
    } else {
      console.log(line)
    }
  })
}

function describeExit(code: number | null, signal: NodeJS.Signals | null) {
  return signal ? `signal ${signal}` : `code ${code}`
}
