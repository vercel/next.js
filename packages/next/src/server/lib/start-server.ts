// Start CPU profile if it wasn't already started.
import './cpu-profile'
import { getNetworkHost } from '../../lib/get-network-host'

import '../next'
import '../require-hook'

import type { IncomingMessage, ServerResponse } from 'http'
import type { SelfSignedCertificate } from '../../lib/mkcert'
import type { WorkerRequestHandler, WorkerUpgradeHandler } from './types'

import fs from 'fs'
import v8 from 'v8'
import path from 'path'
import http from 'http'
import https from 'https'
import os from 'os'
import { exec } from 'child_process'
import * as Log from '../../build/output/log'
import setupDebug from 'next/dist/compiled/debug'
import {
  blockOnOutputWrites,
  getMemoryRestartStats,
  RESTART_EXIT_CODE,
} from './utils'
import { formatHostname } from './format-hostname'
import { initialize } from './router-server'
import {
  CONFIG_FILES,
  PHASE_DEVELOPMENT_SERVER,
} from '../../shared/lib/constants'
import {
  getEnvInfo,
  logExperimentalInfo,
  logStartInfo,
  syncAgentUpgradeForDev,
  syncAgentFeedbackForDev,
  syncAgentRulesForDev,
} from './app-info-log'
import type { AgentFilesResult } from './generate-agent-files'
import { validateTurboNextConfig } from '../../lib/turbopack-warning'
import {
  Span,
  flushAllTraces,
  exportTraceState,
  initializeTraceState,
  trace,
} from '../../trace'
import { isIPv6 } from './is-ipv6'
import { AsyncCallbackSet } from './async-callback-set'
import type { NextServer } from '../next'
import { durationToString } from '../../build/duration-to-string'
import { isCI } from '../ci-info'
import {
  restoreSwitchyardConnection,
  SWITCHYARD_HEADER_OVERHEAD,
} from './switchyard-connection'

const debug = setupDebug('next:start-server')
let startServerSpan: Span | undefined
let devServerSessionSpan: Span | undefined

function finalizeDevSession(reason: string) {
  devServerSessionSpan?.setAttribute('exit.reason', reason)
  devServerSessionSpan?.stop()
  flushAllTraces()
  if (devServerSessionSpan) {
    const { closeReporting } =
      require('./trace/local-span-replay.node') as typeof import('./trace/local-span-replay.node')
    closeReporting()
  }
}

/**
 * Get the process ID (PID) of the process using the specified port
 */
async function getProcessIdUsingPort(port: number): Promise<string | null> {
  const timeoutMs = 250
  const processLookupController = new AbortController()

  const pidPromise = new Promise<string | null>((resolve) => {
    const handleError = (error: Error) => {
      debug('Failed to get process ID for port', port, error)
      resolve(null)
    }

    try {
      // Use lsof on Unix-like systems (macOS, Linux)
      if (process.platform !== 'win32') {
        exec(
          `lsof -ti:${port} -sTCP:LISTEN`,
          { signal: processLookupController.signal },
          (error, stdout) => {
            if (error) {
              handleError(error)
              return
            }
            // `-sTCP` will ensure there's only one port, clean up output
            const pid = stdout.trim()
            resolve(pid || null)
          }
        )
      } else {
        // Use netstat on Windows
        exec(
          `netstat -ano | findstr /C:":${port} " | findstr LISTENING`,
          { signal: processLookupController.signal },
          (error, stdout) => {
            if (error) {
              handleError(error)
              return
            }
            // Clean up output and extract PID
            const cleanOutput = stdout.replace(/\s+/g, ' ').trim()
            if (cleanOutput) {
              const lines = cleanOutput.split('\n')
              const firstLine = lines[0].trim()
              if (firstLine) {
                const parts = firstLine.split(' ')
                const pid = parts[parts.length - 1]
                resolve(pid || null)
              } else {
                resolve(null)
              }
            } else {
              resolve(null)
            }
          }
        )
      }
    } catch (cause) {
      handleError(
        new Error('Unexpected error during process lookup', { cause })
      )
    }
  })

  const timeoutId = setTimeout(() => {
    processLookupController.abort(
      `PID detection timed out after ${timeoutMs}ms for port ${port}.`
    )
  }, timeoutMs)

  pidPromise.finally(() => clearTimeout(timeoutId))

  return pidPromise
}

export interface StartServerOptions {
  dir: string
  port: number
  isDev: boolean
  hostname?: string
  allowRetry?: boolean
  customServer?: boolean
  minimalMode?: boolean
  keepAliveTimeout?: number
  // this is dev-server only
  selfSignedCertificate?: SelfSignedCertificate
  serverFastRefresh?: boolean
  /**
   * Set when another process owns the public port and forwards to this
   * server (see `switchyard.ts`). Runs once this server listens, before the
   * URLs print, and returns the public address.
   */
  beforeStartLog?: (privateServer: PrivateServer) => Promise<PublicServer>
  /**
   * Bind again if the OS picks this port for a `port: 0` listener, so a
   * Switchyard can take it.
   */
  avoidPort?: number
  /** Authenticates client connection metadata from Switchyard. */
  switchyardToken?: string
}

/** This server's port and HTTP limits, passed to the public listener. */
export type PrivateServer = {
  port: number
  keepAliveTimeout: number
  headersTimeout: number
  requestTimeout: number
  maxHeaderSize: number
}

/** The address clients use, when it isn't the one this server listens on. */
export type PublicServer = {
  hostname: string | undefined
  port: number
  /** Stops accepting connections and resolves once in-flight requests end. */
  close: () => Promise<void>
  /**
   * Gives Switchyard the route table, once the router has loaded the
   * app. Until then Switchyard sends every request to this Node server.
   */
  setRouteTable?: (
    table: import('./switchyard-route-table').SwitchyardRouteTable
  ) => void
}

export async function getRequestHandlers({
  dir,
  port,
  isDev,
  onDevServerCleanup,
  server,
  hostname,
  minimalMode,
  keepAliveTimeout,
  experimentalHttpsServer,
  serverFastRefresh,
  quiet,
}: {
  dir: string
  port: number
  isDev: boolean
  onDevServerCleanup: ((listener: () => Promise<void>) => void) | undefined
  server?: import('http').Server
  hostname?: string
  minimalMode?: boolean
  keepAliveTimeout?: number
  experimentalHttpsServer?: boolean
  serverFastRefresh?: boolean
  quiet?: boolean
}): ReturnType<typeof initialize> {
  return initialize({
    dir,
    port,
    hostname,
    onDevServerCleanup,
    dev: isDev,
    minimalMode,
    server,
    keepAliveTimeout,
    experimentalHttpsServer,
    serverFastRefresh,
    startServerSpan,
    devServerSessionSpan,
    quiet,
  })
}

export type StartServerResult = {
  distDir: string
}

export async function startServer(
  serverOptions: StartServerOptions
): Promise<StartServerResult> {
  const {
    dir,
    isDev,
    hostname,
    minimalMode,
    allowRetry,
    keepAliveTimeout,
    selfSignedCertificate,
    serverFastRefresh,
  } = serverOptions
  let { port } = serverOptions
  const switchyardToken = serverOptions.switchyardToken
    ? Buffer.from(serverOptions.switchyardToken)
    : undefined

  process.title = `next-server (v${process.env.__NEXT_VERSION})`
  let handlersReady = () => {}
  let handlersError = () => {}
  let memoryRestartStarted = false

  let handlersPromise: Promise<void> | undefined = new Promise<void>(
    (resolve, reject) => {
      handlersReady = resolve
      handlersError = reject
    }
  )
  let requestHandler: WorkerRequestHandler = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    if (handlersPromise) {
      await handlersPromise
      return requestHandler(req, res)
    }
    throw new Error('Invariant request handler was not setup')
  }
  let upgradeHandler: WorkerUpgradeHandler = async (
    req,
    socket,
    head
  ): Promise<void> => {
    if (handlersPromise) {
      await handlersPromise
      return upgradeHandler(req, socket, head)
    }
    throw new Error('Invariant upgrade handler was not setup')
  }

  let nextServer: NextServer | undefined
  let devMemoryThresholdRestart = true

  // setup server listener as fast as possible
  if (selfSignedCertificate && !isDev) {
    throw new Error(
      'Using a self signed certificate is only supported with `next dev`.'
    )
  }

  async function requestListener(req: IncomingMessage, res: ServerResponse) {
    try {
      if (
        switchyardToken &&
        !restoreSwitchyardConnection(req, switchyardToken)
      ) {
        res.writeHead(400, { Connection: 'close' })
        res.end()
        return
      }
      if (handlersPromise) {
        await handlersPromise
        handlersPromise = undefined
      }
      await requestHandler(req, res)
    } catch (err) {
      res.statusCode = 500
      res.end('Internal Server Error')
      Log.error(`Failed to handle request for ${req.url}`)
      console.error(err)
    } finally {
      const memoryRestartStats = getMemoryRestartStats(
        isDev,
        devMemoryThresholdRestart,
        v8.getHeapStatistics
      )
      if (memoryRestartStats && !memoryRestartStarted) {
        memoryRestartStarted = true
        Log.warn(
          `Server is approaching the used memory threshold, restarting...`
        )
        trace(
          'server-restart-close-to-memory-threshold',
          undefined,
          {
            'memory.heapSizeLimit': String(memoryRestartStats.heap_size_limit),
            'memory.heapUsed': String(memoryRestartStats.used_heap_size),
          },
          { reportToOtel: true }
        ).stop()
        finalizeDevSession('memory-threshold')
        process.exit(RESTART_EXIT_CODE)
      }
    }
  }

  const server = selfSignedCertificate
    ? https.createServer(
        {
          key: fs.readFileSync(selfSignedCertificate.key),
          cert: fs.readFileSync(selfSignedCertificate.cert),
        },
        requestListener
      )
    : http.createServer(
        {
          maxHeaderSize: switchyardToken
            ? http.maxHeaderSize + SWITCHYARD_HEADER_OVERHEAD
            : undefined,
        },
        requestListener
      )

  if (keepAliveTimeout) {
    server.keepAliveTimeout = keepAliveTimeout
  }
  server.on('upgrade', async (req, socket, head) => {
    try {
      if (
        switchyardToken &&
        !restoreSwitchyardConnection(req, switchyardToken)
      ) {
        socket.destroy()
        return
      }
      await upgradeHandler(req, socket, head)
    } catch (err) {
      socket.destroy()
      Log.error(`Failed to handle request for ${req.url}`)
      console.error(err)
    }
  })

  let portRetryCount = 0
  const originalPort = port

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (
      allowRetry &&
      port &&
      isDev &&
      err.code === 'EADDRINUSE' &&
      portRetryCount < 10
    ) {
      port += 1
      portRetryCount += 1
      server.listen(port, hostname)
    } else {
      Log.error(`Failed to start server`)
      console.error(err)
      process.exit(1)
    }
  })

  let cleanupListeners = isDev ? new AsyncCallbackSet() : undefined

  const distDir = await new Promise<string>((resolve) => {
    server.on('listening', async () => {
      const addr = server.address()
      const actualHostname = formatHostname(
        typeof addr === 'object'
          ? addr?.address || hostname || 'localhost'
          : addr
      )
      port = typeof addr === 'object' ? addr?.port || port : port

      if (serverOptions.avoidPort && port === serverOptions.avoidPort) {
        debug(
          'the OS gave the Node server port %d, which Switchyard needs as its public port; binding the Node server to another port',
          port
        )
        server.close(() => server.listen(0, hostname))
        return
      }

      // With Switchyard (`beforeStartLog` set), start it now and switch to
      // its public address: the URLs printed below, `PORT`, and the hostname
      // and port the router builds `request.url` from all use the public port,
      // so the app sees the same values as without Switchyard. Only
      // `__NEXT_PRIVATE_ORIGIN` keeps the Node server's own address
      // (`privateAppUrl`), because Node uses it to send requests to itself
      // (server actions), and those don't need to pass through Switchyard.
      const privateAppUrl = `http://${actualHostname}:${port}`
      let publicServer: PublicServer | undefined
      if (serverOptions.beforeStartLog) {
        try {
          publicServer = await serverOptions.beforeStartLog({
            port,
            keepAliveTimeout: server.keepAliveTimeout,
            headersTimeout: server.headersTimeout,
            requestTimeout: server.requestTimeout,
            maxHeaderSize: http.maxHeaderSize,
          })
        } catch (err) {
          Log.error(`Failed to start server`)
          console.error(err)
          process.exit(1)
        }
      }
      const publicHostname = publicServer ? publicServer.hostname : hostname
      if (publicServer) {
        port = publicServer.port
      }
      const publicActualHostname = publicServer
        ? publicHostname
          ? formatHostname(publicHostname)
          : '[::]'
        : actualHostname
      const formattedHostname =
        !publicHostname || publicActualHostname === '0.0.0.0'
          ? 'localhost'
          : publicActualHostname === '[::]'
            ? '[::1]'
            : formatHostname(publicHostname)

      if (portRetryCount) {
        const pid = await getProcessIdUsingPort(originalPort)
        if (pid) {
          Log.warn(
            `Port ${originalPort} is in use by process ${pid}, using available port ${port} instead.`
          )
        } else {
          Log.warn(
            `Port ${originalPort} is in use by an unknown process, using available port ${port} instead.`
          )
        }
      }

      const networkHostname =
        publicHostname ??
        getNetworkHost(isIPv6(publicActualHostname) ? 'IPv6' : 'IPv4')

      const protocol = selfSignedCertificate ? 'https' : 'http'

      const networkUrl = networkHostname
        ? `${protocol}://${formatHostname(networkHostname)}:${port}`
        : null

      const appUrl = `${protocol}://${formattedHostname}:${port}`

      // Store the selected port to:
      // - expose it to render workers
      // - re-use it for automatic dev server restarts with a randomly selected port
      process.env.PORT = port + ''

      process.env.__NEXT_PRIVATE_ORIGIN = publicServer ? privateAppUrl : appUrl

      // Set experimental HTTPS flag for metadata resolution
      if (selfSignedCertificate) {
        process.env.__NEXT_EXPERIMENTAL_HTTPS = '1'
      }

      // Get env info first (fast, doesn't require config)
      const envInfo = isDev ? getEnvInfo(dir) : undefined

      // Log basic startup info immediately (before loading config)
      logStartInfo({
        networkUrl,
        appUrl,
        envInfo,
        logBundler: isDev,
      })

      // Calculate and log "Ready in X" before loading config
      // so it reflects actual framework startup time.
      // NEXT_PRIVATE_START_TIME is set by bin/next.ts or cli/next-start.ts.
      const startTime = parseInt(process.env.NEXT_PRIVATE_START_TIME || '0', 10)
      const endTime = Date.now()
      const startServerProcessDurationMs = startTime ? endTime - startTime : 0

      const formattedStartDuration = durationToString(
        startServerProcessDurationMs / 1000
      )

      Log.event(`Ready in ${formattedStartDuration}`)

      try {
        let cleanupStarted = false
        let closeUpgraded: (() => void) | null = null
        const cleanup = (signal: 'SIGINT' | 'SIGTERM') => {
          if (cleanupStarted) {
            // We can get duplicate signals, e.g. when `ctrl+c` is used in an
            // interactive shell (i.e. bash, zsh), the shell will recursively
            // send SIGINT to children. The parent `next-dev` process will also
            // send us SIGINT.
            return
          }
          cleanupStarted = true
          ;(async () => {
            debug('start-server process cleanup')

            // first, stop accepting new connections and finish pending requests,
            // because they might affect `nextServer.close()` (e.g. by scheduling an `after`)
            //
            // With Switchyard on, it stops first: it stops accepting and
            // finishes the requests it already has, which still need Node.
            // Closing Node's server at the same time would refuse Switchyard's
            // new connections to Node and turn those requests into 502s.
            await publicServer?.close()
            await new Promise<void>((res) => {
              server.close((err) => {
                if (err) console.error(err)
                res()
              })
              if (isDev) {
                server.closeAllConnections()
                closeUpgraded?.()
              }
            })

            // now that no new requests can come in, clean up the rest
            await Promise.all([
              nextServer?.close().catch(console.error),
              cleanupListeners?.runAll().catch(console.error),
            ])

            // Flush any remaining traces to the trace file on shutdown
            if (isDev) finalizeDevSession(signal)
            else flushAllTraces()

            // Flush telemetry if this is a dev server
            if (isDev) {
              try {
                const { traceGlobals } =
                  require('../../trace/shared') as typeof import('../../trace/shared')
                const telemetry = traceGlobals.get('telemetry') as
                  | InstanceType<
                      typeof import('../../telemetry/storage').Telemetry
                    >
                  | undefined
                if (telemetry) {
                  // Use flushDetached to avoid blocking process exit
                  // Each process writes to a unique file (_events_${pid}.json)
                  // to avoid race conditions with the parent process
                  telemetry.flushDetached({
                    mode: 'dev',
                    dir,
                    events: null,
                  })
                }
              } catch (_) {
                // Ignore telemetry errors during cleanup
              }
            }

            debug('start-server process cleanup finished')

            // Exit with signal-based exit code (128 + signal number) so that
            // Node.js treats this as a signal termination, not a normal exit.
            // This avoids waiting for the debugger to disconnect.
            switch (signal) {
              case 'SIGINT':
                process.exit(130)
                break
              case 'SIGTERM':
                process.exit(143)
                break
              default:
                // Make sure all handled signals have explicit exit codes.
                // This is just a fallback to guard against unsound types.
                signal satisfies never
                process.exit(128)
            }
          })()
        }

        // Make sure commands gracefully respect termination signals (e.g. from Docker)
        // Allow the graceful termination to be manually configurable
        if (!process.env.NEXT_MANUAL_SIG_HANDLE) {
          process.on('SIGINT', cleanup)
          process.on('SIGTERM', cleanup)
        }

        // Now load config via getRequestHandlers (single loadConfig call)
        const initResult = await getRequestHandlers({
          dir,
          port,
          isDev,
          onDevServerCleanup: cleanupListeners
            ? cleanupListeners.add.bind(cleanupListeners)
            : undefined,
          server,
          hostname: publicHostname,
          minimalMode,
          keepAliveTimeout,
          experimentalHttpsServer: !!selfSignedCertificate,
          serverFastRefresh,
        })
        devMemoryThresholdRestart = initResult.devMemoryThresholdRestart
        requestHandler = initResult.requestHandler
        upgradeHandler = initResult.upgradeHandler
        nextServer = initResult.server
        closeUpgraded = initResult.closeUpgraded
        if (publicServer?.setRouteTable && initResult.getSwitchyardRouteTable) {
          publicServer.setRouteTable(initResult.getSwitchyardRouteTable())
        }

        // Log config-dependent startup information.
        if (isDev) {
          if (initResult.mcpServer) {
            Log.bootstrap(`- MCP:           ${appUrl}/_next/mcp`)
          }

          logExperimentalInfo({
            experimentalFeatures: initResult.experimentalFeatures,
            cacheComponents: initResult.cacheComponents,
            partialPrefetching: initResult.partialPrefetching,
          })

          logAgentFileSync(
            await syncAgentRulesForDev(dir, initResult.agentRules !== false),
            (files) =>
              `Generated ${files} for AI agents. Set \`agentRules: false\` in next.config to disable.`,
            (files) =>
              `Removed agent rules from ${files} because \`agentRules\` is disabled.`
          )

          logAgentFileSync(
            await syncAgentUpgradeForDev(
              dir,
              initResult.agentUpgrade !== false
            ),
            (files) =>
              `Generated upgrade instructions in ${files}. Set \`experimental.agentUpgrade: false\` in next.config to disable.`,
            (files) =>
              `Removed upgrade instructions from ${files} because \`experimental.agentUpgrade\` is disabled.`
          )

          const agentFeedbackConfigured = initResult.agentFeedback === true
          // A temporary runtime opt-out preserves instructions only while the
          // project still enables feedback. Explicit disablement must clean up.
          if (
            !isCI &&
            (!agentFeedbackConfigured || !process.env.NEXT_TELEMETRY_DISABLED)
          ) {
            const { traceGlobals } =
              require('../../trace/shared') as typeof import('../../trace/shared')
            const telemetry = traceGlobals.get('telemetry') as
              | InstanceType<typeof import('../../telemetry/storage').Telemetry>
              | undefined
            const telemetryEnabled = telemetry?.isEnabled === true

            logAgentFileSync(
              await syncAgentFeedbackForDev(
                dir,
                agentFeedbackConfigured && telemetryEnabled
              ),
              (files) =>
                `Generated agent feedback instructions in ${files}. Set \`experimental.agentFeedback: false\` in next.config to disable.`,
              (files) =>
                agentFeedbackConfigured
                  ? `Removed agent feedback instructions from ${files} because Next.js Telemetry is disabled.`
                  : `Removed agent feedback instructions from ${files} because \`experimental.agentFeedback\` is disabled.`
            )
          }
        }

        handlersReady()

        if (process.env.TURBOPACK && isDev) {
          await validateTurboNextConfig({
            dir: serverOptions.dir,
            configPhase: PHASE_DEVELOPMENT_SERVER,
          })
        }

        resolve(initResult.distDir)
      } catch (err) {
        // fatal error if we can't setup
        handlersError()
        console.error(err)
        process.exit(1)
      }
    })
    server.listen(port, hostname)
  })

  // Watch config files for changes and distDir ancestors for deletion.
  if (isDev) {
    // Note: dir is absolute and normalized (`..` segments removed), `absDistDir`
    // is also normalized because `path.join()` performs normalization. `distDir`
    // does not have to be inside of `dir`!
    const absDistDir = path.join(dir, distDir)
    // always watch dir and absDistDir
    const dirWatchPaths: string[] = [dir, absDistDir]
    // also watch ancestors of absDistDir that are inside of dir.
    let prevAncestor = absDistDir
    while (true) {
      const nextAncestor = path.dirname(prevAncestor)
      // note: `dirname('/') === '/'` if we happen to reach the FS root
      if (
        !nextAncestor.startsWith(dir + path.sep) ||
        nextAncestor === prevAncestor
      ) {
        break
      }
      dirWatchPaths.push(nextAncestor)
      prevAncestor = nextAncestor
    }

    const configFiles = CONFIG_FILES.map((file) => path.join(dir, file))
    const Watchpack =
      require('next/dist/compiled/watchpack') as typeof import('next/dist/compiled/watchpack').default
    const wp = new Watchpack()
    wp.watch({
      files: configFiles,
      missing: dirWatchPaths,
    })
    wp.on('change', async (filename) => {
      if (!configFiles.includes(filename)) {
        return
      }
      Log.warn(
        `Found a change in ${path.basename(
          filename
        )}. Restarting the server to apply the changes...`
      )
      finalizeDevSession('config-change')
      process.exit(RESTART_EXIT_CODE)
    })
    wp.on('remove', async (removedPath: string) => {
      if (dirWatchPaths.includes(removedPath)) {
        Log.error(
          `The directory at "${removedPath}" was deleted.\n\n` +
            'Deleting this directory removes caches and will cause slower ' +
            'performance.\n\n' +
            'Deleting this directory while Next.js is running can lead to ' +
            'undefined behavior. Restarting the server to recover...'
        )
        finalizeDevSession('output-directory-removed')
        process.exit(RESTART_EXIT_CODE)
      }
    })
  }

  return { distDir }
}

if (process.env.NEXT_PRIVATE_WORKER && process.send) {
  // Output is piped to the CLI to hold it while the upgrade menu is open.
  if (process.env.NEXT_PRIVATE_PROMPT_OUTPUT === '1') {
    blockOnOutputWrites()
  }
  process.addListener('message', async (msg: any) => {
    if (
      msg &&
      typeof msg === 'object' &&
      typeof msg.nextTerminalColumns === 'number'
    ) {
      // The CLI's terminal was resized. Code frames read this width.
      process.env.NEXT_PRIVATE_TERMINAL_COLUMNS = String(
        msg.nextTerminalColumns
      )
      return
    }
    if (
      msg &&
      typeof msg === 'object' &&
      msg.nextWorkerOptions &&
      process.send
    ) {
      let enabledFeaturesFromParent = {}
      if (process.env.NEXT_PRIVATE_ENABLED_FEATURES) {
        const parsed = JSON.parse(process.env.NEXT_PRIVATE_ENABLED_FEATURES)
        enabledFeaturesFromParent = Object.fromEntries(
          Object.entries(parsed).map(([key, value]) => [
            `feature.${key}`,
            value,
          ])
        )
      }

      let rageRestartAttrsFromParent = {}
      if (process.env.NEXT_PRIVATE_DEV_SPAN_ATTRS) {
        rageRestartAttrsFromParent = JSON.parse(
          process.env.NEXT_PRIVATE_DEV_SPAN_ATTRS
        )
      }

      initializeTraceState({
        lastId: Number(process.env.NEXT_PRIVATE_TRACE_LAST_ID ?? 0),
      })
      devServerSessionSpan = new Span({
        name: 'dev-server-session',
        reportToOtel: true,
        reportingRoot: true,
        parent: null,
        wallStartTimeMs: Math.floor(performance.timeOrigin),
        attrs: {
          ...enabledFeaturesFromParent,
          ...rageRestartAttrsFromParent,
        },
      })
      const result = await devServerSessionSpan
        .traceChild(
          'start-dev-server',
          {
            cpus: String(os.availableParallelism()),
            platform: os.platform(),
            'memory.freeMem': String(os.freemem()),
            'memory.totalMem': String(os.totalmem()),
            'memory.heapSizeLimit': String(
              v8.getHeapStatistics().heap_size_limit
            ),
            ...enabledFeaturesFromParent,
            ...rageRestartAttrsFromParent,
          },
          {
            reportingRoot: !devServerSessionSpan,
            reportToOtel: true,
            recordToInsights: true,
            scope: true,
          }
        )
        .traceAsyncFn(async (span) => {
          startServerSpan = span!
          initializeTraceState({
            ...exportTraceState(),
            defaultParentSpanId: startServerSpan.getId(),
          })
          const started = await startServer(msg.nextWorkerOptions)
          const memoryUsage = process.memoryUsage()
          span!.setAttribute('memory.rss', String(memoryUsage.rss))
          span!.setAttribute('memory.heapTotal', String(memoryUsage.heapTotal))
          span!.setAttribute('memory.heapUsed', String(memoryUsage.heapUsed))
          const { getSessionAttributes } =
            require('../../trace/session') as typeof import('../../trace/session')
          const { traceGlobals } =
            require('../../trace/shared') as typeof import('../../trace/shared')
          const attributes = getSessionAttributes(
            msg.nextWorkerOptions.dir,
            'dev',
            !!process.env.TURBOPACK,
            traceGlobals.get('telemetry')
          )
          for (const [key, value] of Object.entries(attributes)) {
            span!.setAttribute(key, value)
            devServerSessionSpan!.setAttribute(key, value)
          }
          return started
        })
      process.send({
        nextServerReady: true,
        port: process.env.PORT,
        distDir: result.distDir,
        telemetryDisabled: process.env.NEXT_TELEMETRY_DISABLED,
      })
    }
  })
  process.send({ nextWorkerReady: true })
}

/**
 * Report which agent files a managed-block sync touched. Silent when the sync
 * was a no-op so every `next dev` start doesn't mention the files.
 */
function logAgentFileSync(
  result: AgentFilesResult | null,
  generatedMessage: (files: string) => string,
  removedMessage: (files: string) => string
): void {
  if (!result) return

  const generated: string[] = []
  const removed: string[] = []
  for (const [file, action] of [['AGENTS.md', result.agentsMd]] as const) {
    if (action === 'created' || action === 'updated') {
      generated.push(file)
    } else if (action === 'removed') {
      removed.push(file)
    }
  }
  if (generated.length > 0) Log.event(generatedMessage(generated.join(' and ')))
  if (removed.length > 0) Log.event(removedMessage(removed.join(' and ')))
}
