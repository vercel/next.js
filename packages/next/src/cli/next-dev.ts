#!/usr/bin/env node

import '../server/lib/cpu-profile'
import { saveCpuProfile } from '../server/lib/cpu-profile'
import type { StartServerOptions } from '../server/lib/start-server'
import {
  RESTART_EXIT_CODE,
  getEffectiveDebugOptions,
  getParsedDebugAddress,
  getMaxOldSpaceSize,
  printAndExit,
  formatNodeOptions,
  formatDebugAddress,
  getParsedNodeOptions,
  type DebugAddress,
} from '../server/lib/utils'
import * as Log from '../build/output/log'
import { getProjectDir } from '../lib/get-project-dir'
import { warnMissingReactDependencies } from '../lib/warn-missing-react-dependencies'
import { ensureProfilesDir } from '../lib/profiles-dir'
import path from 'path'
import { traceGlobals } from '../trace/shared'
import { Telemetry } from '../telemetry/storage'
import { findPagesDir } from '../lib/find-pages-dir'
import { fileExists, FileType } from '../lib/file-exists'
import { getNpxCommand } from '../lib/helpers/get-npx-command'
import { createSelfSignedCertificate } from '../lib/mkcert'
import type { SelfSignedCertificate } from '../lib/mkcert'
import uploadTrace from '../trace/upload-trace'
import { initialEnv, loadEnvConfig } from '@next/env'
import { fork } from 'child_process'
import type { ChildProcess } from 'child_process'
import type { UpgradeContext, UpgradeReminder } from '../lib/upgrade/nudge'
import {
  closedUpgradeMenu,
  createPromptOutput,
  drainPromptOutput,
  flushUpgradeTelemetry,
  getPromptOutputEnv,
  reassertRawMode,
  showUpgradeMenu,
  type UpgradeMenuResult,
} from '../lib/upgrade/prompt-output'
import {
  getReservedPortExplanation,
  isPortIsReserved,
} from '../lib/helpers/get-reserved-port'
import { getCacheDirectory } from '../lib/helpers/get-cache-directory'
import { getGitBranch } from '../lib/helpers/git'
import os from 'os'
import fs from 'node:fs'
import { once } from 'node:events'
import { clearTimeout } from 'timers'
import { trace, initializeTraceState, exportTraceState } from '../trace'
import { traceId } from '../trace/shared'
import { Bundler, parseBundlerArgs } from '../lib/bundler'

export type NextDevOptions = {
  disableSourceMaps: boolean
  // Commander is not putting `--inspect` through the arg parser
  inspect?: DebugAddress | true
  turbo?: boolean
  turbopack?: boolean
  webpack?: boolean
  customWebpack?: boolean
  port: number
  hostname?: string
  experimentalHttps?: boolean
  experimentalHttpsKey?: string
  experimentalHttpsCert?: string
  experimentalHttpsCa?: string
  experimentalUploadTrace?: string
  experimentalNextConfigStripTypes?: boolean
  experimentalCpuProf?: boolean
  serverFastRefresh?: boolean
  internalTrace?: string | boolean
}

type PortSource = 'cli' | 'default' | 'env'

let dir: string
let child: undefined | ChildProcess
// distDir is received from the child process via IPC, used for telemetry and trace.
let distDir: string | undefined
let serverTelemetrySettings: { disabled: string | undefined } | undefined
let isTurbopack: boolean
let traceUploadUrl: string
let sessionStopHandled = false
let upgradeController: AbortController | null = null
let upgradeMenu: Promise<UpgradeMenuResult> | undefined
// Holds the dev server's output while the upgrade menu is open.
const promptOutput = createPromptOutput()
let upgradeOffered = false
let upgradeInProgress = false
let interruption: NodeJS.Signals | null = null
// Set when the server child was terminated by a signal that this process did
// not send, so that `next dev` exits with the conventional 128 + signal code.
let childExitSignal: NodeJS.Signals | null = null
let devSpanAttrs: { 'rage-restart': boolean; 'missing-next-dir': boolean } = {
  'rage-restart': false,
  'missing-next-dir': false,
}
const sessionStarted = Date.now()
const sessionSpan = trace('next-dev')

// If the user restarts the dev server within this window we count it as a "rage restart".
const RAGE_RESTART_THRESHOLD_MS = 90_000

// Shape of a single project entry in the dev-state.json file.
// All fields are optional so older entries without gitBranch are still valid.
type DevStateEntry = {
  stopTime?: number
  distDirPath?: string
  gitBranch?: string
}

// Single shared file for all projects — keyed by project directory path.
const DEV_STATE_FILE = path.join(
  getCacheDirectory('nextjs-nodejs'),
  'dev-state.json'
)

// Only a dev server spawned by next experimental-check reports readiness to that CLI.
const startedByCheck =
  process.env.NEXT_PRIVATE_CHECK_SERVER === '1' && !!process.send

// How long should we wait for the child to cleanly exit after sending
// SIGINT/SIGTERM to the child process before sending SIGKILL?
const CHILD_EXIT_TIMEOUT_MS = parseInt(
  process.env.NEXT_EXIT_TIMEOUT_MS ?? (startedByCheck ? '5000' : '100'),
  10
)
const shouldWaitForChildExit =
  process.env.__NEXT_DEV_WAIT_FOR_TURBOPACK_SHUTDOWN === '1'

const handleSessionStop = async (
  signal: NodeJS.Signals | number | null,
  exit = true
) => {
  if (signal != null && child?.pid) {
    child.kill(signal)
  }
  if (sessionStopHandled) {
    return
  }
  sessionStopHandled = true
  const interruptedUpgrade = upgradeInProgress
  // Close the menu and let it print what it held.
  upgradeController?.abort()
  await closedUpgradeMenu(upgradeMenu)

  // Capture the child's exit code if it has already exited and caused the
  // session stop (via the 'exit' event), otherwise assume success (0). A
  // worker that exited to restart is not a failure.
  const exitCode =
    child?.exitCode === RESTART_EXIT_CODE ? 0 : child?.exitCode || 0

  if (
    signal != null &&
    child?.pid &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    let exitTimeout: NodeJS.Timeout | undefined
    if (!shouldWaitForChildExit) {
      exitTimeout = setTimeout(() => {
        child?.kill('SIGKILL')
      }, CHILD_EXIT_TIMEOUT_MS)
    }
    await once(child, 'exit').catch(() => {})
    if (exitTimeout) clearTimeout(exitTimeout)
    await drainPromptOutput(child)
  }

  sessionSpan.stop()

  try {
    const { eventCliSessionStopped } =
      require('../telemetry/events/session-stopped') as typeof import('../telemetry/events/session-stopped')

    let pagesDir: boolean = !!traceGlobals.get('pagesDir')
    let appDir: boolean = !!traceGlobals.get('appDir')

    if (
      typeof traceGlobals.get('pagesDir') === 'undefined' ||
      typeof traceGlobals.get('appDir') === 'undefined'
    ) {
      const pagesResult = findPagesDir(dir)
      appDir = !!pagesResult.appDir
      pagesDir = !!pagesResult.pagesDir
    }

    // The CLI parent does not load config; read .env opt-outs before creating telemetry.
    loadEnvConfig(dir, true)
    if (serverTelemetrySettings?.disabled) {
      process.env.NEXT_TELEMETRY_DISABLED = serverTelemetrySettings.disabled
    }
    // Config may have opted out before startup failed. Do not assume telemetry
    // is enabled until the current server child has reported its setting.
    const telemetry = serverTelemetrySettings
      ? (traceGlobals.get('telemetry') as InstanceType<
          typeof import('../telemetry/storage').Telemetry
        >) ||
        new Telemetry({
          distDir: path.join(dir, distDir || '.next'),
        })
      : undefined

    telemetry?.record(
      eventCliSessionStopped({
        cliCommand: 'dev',
        turboFlag: isTurbopack,
        durationMilliseconds: Date.now() - sessionStarted,
        pagesDir,
        appDir,
      }),
      true
    )
    telemetry?.flushDetached({ mode: 'dev', dir, events: null })
  } catch (_) {
    // errors here aren't actionable so don't add
    // noise to the output
  }

  if (traceUploadUrl && distDir) {
    uploadTrace({
      traceUploadUrl,
      mode: 'dev',
      projectDir: dir,
      distDir,
      isTurboSession: isTurbopack,
    })

    writeDevState()
  }

  // Save CPU profile if it was enabled (before exiting)
  saveCpuProfile()

  // ensure we re-enable the terminal cursor before exiting
  // the program, or the cursor could remain hidden
  process.stdout.write('\x1B[?25h')
  process.stdout.write('\n')
  if (exit) {
    await flushUpgradeTelemetry()
    process.exit(
      interruption && (interruption === 'SIGHUP' || interruptedUpgrade)
        ? 128 + os.constants.signals[interruption]
        : childExitSignal
          ? 128 + os.constants.signals[childExitSignal]
          : exitCode
    )
  }
}

const onInterrupt = () => {
  interruption = 'SIGINT'
  void handleSessionStop('SIGINT')
}
const onTerminate = () => {
  interruption = 'SIGTERM'
  void handleSessionStop('SIGTERM')
}
const onHangup = () => {
  interruption = 'SIGHUP'
  void handleSessionStop('SIGTERM')
}
process.on('SIGINT', onInterrupt)
process.on('SIGTERM', onTerminate)

// exit event must be synchronous
process.on('exit', () => {
  child?.kill('SIGKILL')
  // Catch aggressive kills (e.g. OOM, unhandled exception) that bypass handleSessionStop.
  // SIGKILL of the parent cannot be caught; for all other exits this ensures state is written.
  if (!sessionStopHandled) {
    writeDevState()
  }
})

const nextDev = async (
  options: NextDevOptions,
  portSource: PortSource,
  directory?: string
) => {
  // Note: parseBundlerArgs can only decide on Turbopack or webpack.
  // Rspack can be configured via next.config.js but next.config.js is not loaded in the main process, only in the child process.
  isTurbopack = parseBundlerArgs(options) === Bundler.Turbopack

  dir = getProjectDir(process.env.NEXT_PRIVATE_DEV_DIR || directory)
  warnMissingReactDependencies(dir)

  const { shouldPromptForUpgrade, runUpgrade } =
    await import('../lib/upgrade/nudge.js')
  const humanUpgrade = await shouldPromptForUpgrade()
  if (humanUpgrade) {
    // The server's output is piped, so it only knows the terminal width it
    // started with. Pass on later resizes.
    process.stdout.on('resize', () => {
      if (child?.connected && process.stdout.columns) {
        child.send({ nextTerminalColumns: process.stdout.columns })
      }
    })
  }
  const allowedUpgradeRetries = new Set<string>()
  async function offerUpgrade(
    context: UpgradeContext,
    initialAssessment: Promise<UpgradeReminder | null> | null,
    telemetryDisabled: string | undefined
  ) {
    process.on('SIGHUP', onHangup)
    upgradeOffered = true
    upgradeInProgress = true
    const controller = new AbortController()
    upgradeController = controller

    upgradeMenu = showUpgradeMenu(promptOutput, {
      dir,
      context,
      command: 'dev',
      signal: controller.signal,
      initialAssessment,
      telemetryDisabled,
    })
    const result = await upgradeMenu
    upgradeController = null

    // Dev is already stopping (e.g. the server crashed).
    if (sessionStopHandled) {
      return
    }
    if (result === 'interrupt') {
      onInterrupt()
      return
    }
    if (result) {
      // The server is stopping, so its output doesn't matter.
      promptOutput.discard()
      await handleSessionStop('SIGTERM', false)
      if (interruption) {
        await flushUpgradeTelemetry()
        process.exit(128 + os.constants.signals[interruption])
      }
      process.off('SIGINT', onInterrupt)
      process.off('SIGTERM', onTerminate)
      process.off('SIGHUP', onHangup)
      const exitCode = await runUpgrade(dir, result.policy, result.nudgeId)
      await flushUpgradeTelemetry()
      process.exit(exitCode)
    }
    upgradeInProgress = false
    process.off('SIGHUP', onHangup)
  }

  // Check if pages dir exists and warn if not
  if (!(await fileExists(dir, FileType.Directory))) {
    printAndExit(`> No such directory exists as the project root: ${dir}`)
  }

  if (options.experimentalCpuProf) {
    Log.info(
      `CPU profiling enabled. Profile will be saved to .next-profiles/ on exit (Ctrl+C).`
    )
  }

  async function preflight(skipOnReboot: boolean) {
    const { getPackageVersion, getDependencies } = (await Promise.resolve(
      require('../lib/get-package-version') as typeof import('../lib/get-package-version')
    )) as typeof import('../lib/get-package-version')

    const [sassVersion, nodeSassVersion] = await Promise.all([
      getPackageVersion({ cwd: dir, name: 'sass' }),
      getPackageVersion({ cwd: dir, name: 'node-sass' }),
    ])
    if (sassVersion && nodeSassVersion) {
      Log.warn(
        'Your project has both `sass` and `node-sass` installed as dependencies, but should only use one or the other. ' +
          'Please remove the `node-sass` dependency from your project. ' +
          ' Read more: https://nextjs.org/docs/messages/duplicate-sass'
      )
    }

    if (!skipOnReboot) {
      const { dependencies, devDependencies } = await getDependencies({
        cwd: dir,
      })

      // Warn if @next/font is installed as a dependency. Ignore `workspace:*` to not warn in the Next.js monorepo.
      if (
        dependencies['@next/font'] ||
        (devDependencies['@next/font'] &&
          devDependencies['@next/font'] !== 'workspace:*')
      ) {
        const command = getNpxCommand(dir)
        Log.warn(
          'Your project has `@next/font` installed as a dependency, please use the built-in `next/font` instead. ' +
            'The `@next/font` package will be removed in Next.js 14. ' +
            `You can migrate by running \`${command} @next/codemod@latest built-in-next-font .\`. Read more: https://nextjs.org/docs/messages/built-in-next-font`
        )
      }
    }
  }

  let port = options.port

  if (isPortIsReserved(port)) {
    printAndExit(getReservedPortExplanation(port), 1)
  }

  // If neither --port nor PORT were specified, it's okay to retry new ports.
  const allowRetry = portSource === 'default'

  // We do not set a default host value here to prevent breaking
  // some set-ups that rely on listening on other interfaces
  const host = options.hostname

  if (
    options.experimentalUploadTrace &&
    !process.env.NEXT_TRACE_UPLOAD_DISABLED
  ) {
    traceUploadUrl = options.experimentalUploadTrace
  }

  if (traceUploadUrl) {
    let isRageRestart = false
    let distDirCleared = false
    try {
      if (fs.existsSync(DEV_STATE_FILE)) {
        const allState = JSON.parse(
          fs.readFileSync(DEV_STATE_FILE, 'utf8')
        ) as Record<string, DevStateEntry>
        const state = allState[dir]
        if (
          state?.stopTime &&
          Date.now() - state.stopTime < RAGE_RESTART_THRESHOLD_MS
        ) {
          // Only flag as a rage restart if the git branch hasn't changed. If
          // either the stored or current branch is unknown, skip the comparison
          // and fall back to time-only detection.
          const storedBranch = state.gitBranch
          const currentBranch = getGitBranch(dir)
          const branchChanged =
            storedBranch && currentBranch && storedBranch !== currentBranch
          if (!branchChanged) {
            isRageRestart = true
          }
        }
        if (state?.distDirPath && !fs.existsSync(state.distDirPath)) {
          distDirCleared = true
        }
      }
    } catch {
      // Corrupt file — leave both flags false
    }
    devSpanAttrs = {
      'rage-restart': isRageRestart,
      'missing-next-dir': distDirCleared,
    }
  }

  const enabledFeatures = Object.fromEntries(
    Object.entries({
      serverFastRefreshDisabled: options.serverFastRefresh === false,
      experimentalCpuProf: options.experimentalCpuProf,
    }).filter(([_, value]) => value)
  )

  for (const [key, value] of Object.entries(enabledFeatures)) {
    sessionSpan.setAttribute(`feature.${key}`, value)
  }

  initializeTraceState({
    ...exportTraceState(),
    defaultParentSpanId: sessionSpan.getId(),
  })

  const devServerOptions: StartServerOptions = {
    dir,
    port,
    allowRetry,
    isDev: true,
    hostname: host,
    serverFastRefresh: options.serverFastRefresh,
  }

  const startServerPath = require.resolve('../server/lib/start-server')

  async function startServer(startServerOptions: StartServerOptions) {
    return new Promise<void>((resolve) => {
      let resolved = false
      const defaultEnv = (initialEnv || process.env) as typeof process.env

      const nodeOptions = getParsedNodeOptions()

      let maxOldSpaceSize: string | number | undefined = getMaxOldSpaceSize()
      if (!maxOldSpaceSize && !process.env.NEXT_DISABLE_MEM_OVERRIDE) {
        const totalMem = os.totalmem()
        const totalMemInMB = Math.floor(totalMem / 1024 / 1024)
        maxOldSpaceSize = Math.floor(totalMemInMB * 0.5).toString()

        nodeOptions['max-old-space-size'] = maxOldSpaceSize

        // Ensure the max_old_space_size is not also set.
        delete nodeOptions['max_old_space_size']
      }

      if (options.disableSourceMaps) {
        delete nodeOptions['enable-source-maps']
      } else {
        nodeOptions['enable-source-maps'] = true
      }

      // A debugged `next dev` process moves its inspector to the server
      // process on the next port, with the same flag, host and publish-uid.
      // Whether it's debugged and where it listens come from Node.js itself,
      // so negations (`--no-inspect`) and later `--inspect-port` overrides
      // are honored. `--inspect-wait` is moved too; otherwise the server
      // inherits it on the parent's port, fails to bind and doesn't wait.
      // (Handled here rather than in the shared `getNodeDebugType`, which
      // also decides which build workers attach a debugger.)
      const parentDebugger = getEffectiveDebugOptions({ includeWait: true })
      const nodeDebugType = parentDebugger.type
      // Drop every inspector option; the effective ones are re-added below.
      for (const key of Object.keys(nodeOptions)) {
        if (/^(no[-_])?(inspect|debug)/.test(key)) {
          delete nodeOptions[key]
        }
      }
      if (nodeDebugType !== undefined && parentDebugger.address) {
        const address: DebugAddress = {
          host: parentDebugger.address.host,
          port:
            parentDebugger.address.port === 0
              ? 0
              : parentDebugger.address.port + 1,
        }
        nodeOptions[nodeDebugType] = formatDebugAddress(address)
      } else if (options.inspect) {
        const address: DebugAddress =
          options.inspect === true
            ? getParsedDebugAddress(true)
            : options.inspect
        nodeOptions.inspect = formatDebugAddress(address)
      }
      // Keep an inherited publish-uid restriction (e.g. stderr only) for
      // whichever inspector the server gets.
      if (
        nodeOptions.inspect !== undefined ||
        nodeOptions['inspect-brk'] !== undefined ||
        nodeOptions['inspect-wait'] !== undefined
      ) {
        if (parentDebugger.publishUid !== undefined) {
          nodeOptions['inspect-publish-uid'] = parentDebugger.publishUid
        }
      }

      const { nodeOptions: formattedNodeOptions, execArgv } =
        formatNodeOptions(nodeOptions)

      // A restarted worker must report its own config-derived opt-out.
      serverTelemetrySettings = undefined
      // Pipe output through us so it can be held while the menu is open.
      child = fork(startServerPath, {
        stdio: humanUpgrade ? ['inherit', 'pipe', 'pipe', 'ipc'] : 'inherit',
        execArgv,
        env: {
          ...defaultEnv,
          ...(humanUpgrade ? getPromptOutputEnv() : undefined),
          ...(isTurbopack ? { TURBOPACK: process.env.TURBOPACK } : undefined),
          __NEXT_DEV_SERVER: '1',
          // A short-lived check often exits before the first idle snapshot.
          // Ask only its worker to persist on shutdown. The CLI still bounds
          // how long it will wait for that worker.
          ...(startedByCheck && isTurbopack
            ? { __NEXT_DEV_WAIT_FOR_TURBOPACK_SHUTDOWN: '1' }
            : undefined),
          NEXT_PRIVATE_START_TIME: process.env.NEXT_PRIVATE_START_TIME,
          NEXT_PRIVATE_WORKER: '1',
          NEXT_PRIVATE_UPGRADE_PROMPT:
            humanUpgrade && !upgradeOffered ? '1' : undefined,
          NEXT_PRIVATE_ALLOWED_UPGRADE_RETRIES: Array.from(
            allowedUpgradeRetries
          ).join(','),
          NEXT_PRIVATE_TRACE_ID: traceId,
          NEXT_PRIVATE_ENABLED_FEATURES: JSON.stringify(enabledFeatures),
          NEXT_PRIVATE_DEV_SPAN_ATTRS: JSON.stringify(devSpanAttrs),
          NODE_EXTRA_CA_CERTS: startServerOptions.selfSignedCertificate
            ? startServerOptions.selfSignedCertificate.rootCA
            : defaultEnv.NODE_EXTRA_CA_CERTS,
          NODE_OPTIONS: formattedNodeOptions,
          // There is a node.js bug on MacOS which causes closing file watchers to be really slow.
          // This limits the number of watchers x mitigate the issue.
          // https://github.com/nodejs/node/issues/29949
          WATCHPACK_WATCHER_LIMIT:
            os.platform() === 'darwin' ? '20' : undefined,
          // Enable CPU profiling if requested
          ...(options.experimentalCpuProf
            ? {
                NEXT_CPU_PROF: '1',
                NEXT_CPU_PROF_DIR: ensureProfilesDir(dir),
                __NEXT_PRIVATE_CPU_PROFILE: 'dev-server',
              }
            : undefined),
          ...(process.env.NEXT_TURBOPACK_TRACING
            ? { NEXT_TURBOPACK_TRACING: process.env.NEXT_TURBOPACK_TRACING }
            : undefined),
        },
      })
      if (humanUpgrade) {
        promptOutput.attach(child)
      }

      child.on('message', (msg: any) => {
        if (msg && typeof msg === 'object') {
          if (
            typeof msg.nextUpgradeRetryAllowed === 'string' &&
            /^[a-f0-9]{64}$/.test(msg.nextUpgradeRetryAllowed)
          ) {
            allowedUpgradeRetries.add(msg.nextUpgradeRetryAllowed)
          } else if (msg.nextUpgradeContext) {
            const context = msg.nextUpgradeContext as UpgradeContext
            distDir = context.distDir
            serverTelemetrySettings = { disabled: msg.telemetryDisabled }
            const initialAssessment =
              msg.nextUpgradeAssessment !== undefined
                ? Promise.resolve(msg.nextUpgradeAssessment)
                : null
            void offerUpgrade(
              context,
              initialAssessment,
              msg.telemetryDisabled
            ).catch(async (error) => {
              console.error(error)
              await handleSessionStop('SIGTERM', false)
              process.exit(1)
            })
          } else if (msg.nextWorkerReady) {
            child?.send({ nextWorkerOptions: startServerOptions })
          } else if (msg.nextServerReady && !resolved) {
            // Preserve opt-outs set by config already evaluated in the server child.
            serverTelemetrySettings = { disabled: msg.telemetryDisabled }
            if (msg.port) {
              // Store the used port in case a random one was selected, so that
              // it can be re-used on automatic dev server restarts.
              port = parseInt(msg.port, 10)
            }
            if (msg.distDir) {
              // Store the distDir from the child process for telemetry and trace uploads.
              distDir = msg.distDir
            }

            if (startedByCheck && process.connected) {
              process.send?.({ nextServerReady: true, port })
            }
            resolved = true
            resolve()
          }
        }
      })

      // A restart replaces `child`, so keep this one.
      const worker = child
      worker.on('exit', async (code, signal) => {
        reassertRawMode()
        // Read the rest of its output first. A restart keeps the menu open.
        await drainPromptOutput(worker)
        if (sessionStopHandled) {
          return
        }
        if (signal) {
          if (upgradeInProgress) {
            interruption ??= signal
            await handleSessionStop(null)
            return
          }
          // Shutdowns initiated by this process returned above. The server
          // handles SIGINT/SIGTERM itself and exits with a code, so a signal
          // exit here means it was killed externally (e.g. by the OOM killer)
          // or crashed. Stop instead of running on without a server.
          // Termination requests (e.g. Ctrl+C before the server installed its
          // handlers) are not errors, so only report other signals.
          if (
            signal !== 'SIGINT' &&
            signal !== 'SIGTERM' &&
            signal !== 'SIGHUP'
          ) {
            Log.error(
              `The Next.js dev server process exited unexpectedly due to signal ${signal}.` +
                (signal === 'SIGKILL'
                  ? ' This can happen when the system runs out of memory.'
                  : '')
            )
          }
          childExitSignal = signal
          await handleSessionStop(/* signal */ null)
          return
        }
        if (code === RESTART_EXIT_CODE) {
          // Starting the dev server will overwrite the `.next/trace` file, so we
          // must upload the existing contents before restarting the server to
          // preserve the metrics.
          if (traceUploadUrl && distDir) {
            uploadTrace({
              traceUploadUrl,
              mode: 'dev',
              projectDir: dir,
              distDir,
              isTurboSession: isTurbopack,
              sync: true,
            })
          }

          // Reset the start time so "Ready in X" reflects the restart
          // duration, not time since the original process started.
          process.env.NEXT_PRIVATE_START_TIME = Date.now().toString()

          return startServer({ ...startServerOptions, port })
        }
        // Call handler (e.g. upload telemetry). Don't try to send a signal to
        // the child, as it has already exited.
        await handleSessionStop(/* signal */ null)
      })
    })
  }

  const runDevServer = async (reboot: boolean) => {
    try {
      if (!!options.experimentalHttps) {
        Log.warn(
          'Self-signed certificates are currently an experimental feature, use with caution.'
        )

        let certificate: SelfSignedCertificate | undefined

        const key = options.experimentalHttpsKey
        const cert = options.experimentalHttpsCert
        const rootCA = options.experimentalHttpsCa

        if (key && cert) {
          certificate = {
            key: path.resolve(key),
            cert: path.resolve(cert),
            rootCA: rootCA ? path.resolve(rootCA) : undefined,
          }
        } else {
          certificate = await createSelfSignedCertificate(host)
        }

        await startServer({
          ...devServerOptions,
          selfSignedCertificate: certificate,
        })
      } else {
        await startServer(devServerOptions)
      }

      // Its warnings would land on the menu's screen and be lost.
      await upgradeMenu
      await preflight(reboot)
    } catch (err) {
      console.error(err)
      process.exit(1)
    }
  }

  await runDevServer(false)
}

function writeDevState(): void {
  if (!traceUploadUrl || !dir) return
  try {
    fs.mkdirSync(path.dirname(DEV_STATE_FILE), { recursive: true })

    let state: Record<string, DevStateEntry> = {}
    try {
      state = JSON.parse(fs.readFileSync(DEV_STATE_FILE, 'utf8'))
    } catch {
      // File missing or corrupt — start with empty state
    }

    // Eagerly remove entries that are stale (older than threshold) or invalid
    // (future timestamps from clock skew or corruption).
    const now = Date.now()
    const cutoff = now - RAGE_RESTART_THRESHOLD_MS
    for (const key of Object.keys(state)) {
      const t = state[key]?.stopTime
      if (!t || t < cutoff || t > now) {
        delete state[key]
      }
    }

    // Update current project
    const gitBranch = getGitBranch(dir)
    state[dir] = {
      stopTime: Date.now(),
      distDirPath: path.join(dir, distDir ?? '.next'),
      ...(gitBranch ? { gitBranch } : {}),
    }

    const { sync: writeFileAtomicSync } =
      require('next/dist/compiled/write-file-atomic') as typeof import('next/dist/compiled/write-file-atomic')
    writeFileAtomicSync(DEV_STATE_FILE, JSON.stringify(state))
  } catch {
    // Best effort — don't interfere with shutdown
  }
}

export { nextDev }
