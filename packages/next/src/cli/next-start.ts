#!/usr/bin/env node

// Ensure NEXT_PRIVATE_START_TIME is set for accurate "Ready in" timing.
// This should already be set by bin/next.ts, but we set it here as a fallback
// in case the module is loaded through a different code path.
if (!process.env.NEXT_PRIVATE_START_TIME) {
  process.env.NEXT_PRIVATE_START_TIME = Date.now().toString()
}

import fs from 'fs'
import path from 'path'
import { createSecureContext } from 'tls'
import '../server/lib/cpu-profile'
import { saveCpuProfile } from '../server/lib/cpu-profile'
import { startServer } from '../server/lib/start-server'
import { isSwitchyardEnabled, startSwitchyard } from '../server/lib/switchyard'
import {
  getParsedDebugAddress,
  formatDebugAddress,
  printAndExit,
  type DebugAddress,
} from '../server/lib/utils'
import { getProjectDir } from '../lib/get-project-dir'
import { warnMissingReactDependencies } from '../lib/warn-missing-react-dependencies'
import {
  getReservedPortExplanation,
  isPortIsReserved,
} from '../lib/helpers/get-reserved-port'
import * as Log from '../build/output/log'
import type { SelfSignedCertificate } from '../lib/mkcert'

export type NextStartOptions = {
  port: number
  hostname?: string
  // Commander is not putting `--inspect` through the arg parser
  inspect?: DebugAddress | true
  keepAliveTimeout?: number
  experimentalHttps?: boolean
  experimentalHttpsKey?: string
  experimentalHttpsCert?: string
  experimentalHttpsCa?: string
  experimentalNextConfigStripTypes?: boolean
  experimentalCpuProf?: boolean
  experimentalNewServer?: boolean
}

/**
 * Start the Next.js server
 *
 * @param options The options for the start command
 * @param directory The directory to start the server in
 */
const nextStart = async (options: NextStartOptions, directory?: string) => {
  const dir = getProjectDir(directory)
  warnMissingReactDependencies(dir)
  const hostname = options.hostname
  const inspect = options.inspect
  const port = options.port
  const keepAliveTimeout = options.keepAliveTimeout

  if (isPortIsReserved(port)) {
    printAndExit(getReservedPortExplanation(port), 1)
  }

  if (inspect) {
    const inspector = await import('inspector')
    const isInspecting = inspector.url() !== undefined
    if (isInspecting) {
      Log.warn(
        `The Node.js debugger port is already open at ${process.debugPort}. Ignoring '--inspect${inspect === true ? '' : `="${formatDebugAddress(inspect)}"`}'.`
      )
    } else {
      const inspectAddress: DebugAddress =
        inspect === true ? getParsedDebugAddress(true) : inspect
      // TODO: Implement --inspect-wait
      const wait = false
      try {
        inspector.open(inspectAddress.port, inspectAddress.host, wait)
      } catch (error) {
        console.error(
          `Failed to start the Node.js inspector with --inspect="${formatDebugAddress(inspectAddress)}":`,
          error
        )
        return process.exit(1)
      }
    }
  }

  if (options.experimentalCpuProf) {
    Log.info(`CPU profiling enabled. Profile will be saved on exit (Ctrl+C).`)
    // Save CPU profile on shutdown signals, but let start-server.ts handle graceful exit
    process.on('SIGTERM', () => saveCpuProfile())
    process.on('SIGINT', () => saveCpuProfile())
  }

  const useSwitchyard = options.experimentalNewServer || isSwitchyardEnabled()
  let certificate: SelfSignedCertificate | undefined

  if (
    !options.experimentalHttps &&
    (options.experimentalHttpsKey || options.experimentalHttpsCert)
  ) {
    printAndExit(
      '> `--experimental-https-key` and `--experimental-https-cert` require `--experimental-https` in `next start`.',
      1
    )
    return
  }

  if (!!options.experimentalHttps) {
    const key = options.experimentalHttpsKey
    const cert = options.experimentalHttpsCert
    const rootCA = options.experimentalHttpsCa

    if (useSwitchyard) {
      printAndExit(
        '> `--experimental-https` in `next start` is not supported with Switchyard.',
        1
      )
      return
    }

    if (!key || !cert) {
      printAndExit(
        '> `--experimental-https` in `next start` requires `--experimental-https-key` and `--experimental-https-cert`.',
        1
      )
      return
    }

    certificate = {
      key: path.resolve(key),
      cert: path.resolve(cert),
      rootCA: rootCA ? path.resolve(rootCA) : undefined,
    }

    for (const file of [
      certificate.key,
      certificate.cert,
      certificate.rootCA,
    ]) {
      if (file && !fs.existsSync(file)) {
        printAndExit(`> HTTPS file not found: ${file}`, 1)
        return
      }
    }

    try {
      createSecureContext({
        key: fs.readFileSync(certificate.key),
        cert: fs.readFileSync(certificate.cert),
        ca: certificate.rootCA
          ? fs.readFileSync(certificate.rootCA)
          : undefined,
      })
    } catch (err) {
      printAndExit(
        `> Invalid HTTPS key, certificate or CA: ${(err as Error).message}`,
        1
      )
      return
    }

    Log.warn(
      'HTTPS in `next start` is an experimental feature, use with caution.'
    )
  }

  const start = useSwitchyard ? startSwitchyard : startServer
  await start({
    dir,
    isDev: false,
    hostname,
    port,
    keepAliveTimeout,
    selfSignedCertificate: certificate,
  })
}

export { nextStart }
