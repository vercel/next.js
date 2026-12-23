import { fork } from 'node:child_process'
import { getFormattedNodeOptionsWithoutInspect } from '../server/lib/utils'

const CONFIG_TIMEOUT_MS = 30_000

/** Resolve the dev distDir without inheriting config output or open handles. */
export function resolveRequestInsightsDistDir(
  projectDir: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = fork(
      require.resolve('./request-insights-config-child'),
      [projectDir],
      {
        // Config output is diagnostic; reserve stdout for the CLI result.
        stdio: ['ignore', 2, 2, 'ipc'],
        // Keep preloads, loaders, and other Node flags, but don't stop the
        // config child at an inherited inspector breakpoint.
        execArgv: process.execArgv.filter(
          (arg) => !/^--inspect(?:[-_](?:brk|wait))?(?:=|$)/.test(arg)
        ),
        env: {
          ...process.env,
          NODE_OPTIONS: getFormattedNodeOptionsWithoutInspect(),
        },
      }
    )
    let distDir: string | undefined
    child.on('message', (message: unknown) => {
      if (typeof message === 'string' && message.length > 0) distDir = message
    })

    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(
        new Error(
          'Timed out loading next.config for dev server discovery. Pass --url to skip discovery.'
        )
      )
    }, CONFIG_TIMEOUT_MS)

    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timeout)
      if (code === 0 && distDir !== undefined) {
        resolve(distDir)
      } else {
        reject(
          new Error(
            `Could not resolve the dev server distDir from next.config (config process exited with ${signal ?? code}). Pass --url to skip discovery.`
          )
        )
      }
    })
  })
}
