import type { IncomingMessage, ServerResponse } from 'http'
import type { DevToolsConfig } from '../dev-overlay/shared'

import { existsSync } from 'fs'
import { readFile, writeFile, mkdir, rename, unlink } from 'fs/promises'
import { dirname, join } from 'path'

import { middlewareResponse } from './middleware-response'
import { devToolsConfigSchema } from '../shared/devtools-config-schema'
import { deepMerge } from '../shared/deepmerge'

const DEVTOOLS_CONFIG_FILENAME = 'next-devtools-config.json'
const DEVTOOLS_CONFIG_MIDDLEWARE_ENDPOINT = '/__nextjs_devtools_config'

const configQueues = new Map<string, Promise<void>>()
let tempFileCounter = 0

function enqueueConfigTask<T>(
  configPath: string,
  task: () => Promise<T>
): Promise<T> {
  const previous = configQueues.get(configPath) ?? Promise.resolve()
  const result = previous.then(task, task)
  const settled = result.then(
    () => undefined,
    () => undefined
  )
  configQueues.set(configPath, settled)
  void settled.finally(() => {
    if (configQueues.get(configPath) === settled) {
      configQueues.delete(configPath)
    }
  })
  return result
}

async function writeConfigAtomically(
  configPath: string,
  data: string
): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true })
  const tempPath = `${configPath}.${process.pid}.${++tempFileCounter}.tmp`
  try {
    await writeFile(tempPath, data)
    await rename(tempPath, configPath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

async function readDevToolsConfigUnlocked(
  configPath: string
): Promise<DevToolsConfig> {
  if (!existsSync(configPath)) {
    await writeConfigAtomically(configPath, JSON.stringify({}))
    return {}
  }

  return JSON.parse(await readFile(configPath, 'utf8'))
}

export function devToolsConfigMiddleware({
  distDir,
  sendUpdateSignal,
}: {
  distDir: string
  sendUpdateSignal: (data: DevToolsConfig) => void
}) {
  const configPath = join(distDir, 'cache', DEVTOOLS_CONFIG_FILENAME)

  return async function devToolsConfigMiddlewareHandler(
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void
  ): Promise<void> {
    const { pathname } = new URL(`http://n${req.url}`)

    if (pathname !== DEVTOOLS_CONFIG_MIDDLEWARE_ENDPOINT) {
      return next()
    }

    if (req.method !== 'POST') {
      return middlewareResponse.methodNotAllowed(res)
    }

    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk))
    }

    let body = Buffer.concat(chunks).toString('utf8')
    try {
      body = JSON.parse(body)
    } catch (error) {
      console.error('[Next.js DevTools] Invalid config body passed:', error)
      return middlewareResponse.badRequest(res)
    }

    const validation = devToolsConfigSchema.safeParse(body)
    if (!validation.success) {
      console.error(
        '[Next.js DevTools] Invalid config passed:',
        validation.error.message
      )
      return middlewareResponse.badRequest(res)
    }

    // Serialize read-modify-write so concurrent config POSTs do not clobber
    // each other or expose partially written JSON to concurrent readers.
    await enqueueConfigTask(configPath, async () => {
      const currentConfig = await readDevToolsConfigUnlocked(configPath)
      const newConfig = deepMerge(currentConfig, validation.data)
      await writeConfigAtomically(
        configPath,
        JSON.stringify(newConfig, null, 2)
      )
      sendUpdateSignal(newConfig)
    })

    return middlewareResponse.noContent(res)
  }
}

export async function getDevToolsConfig(
  distDir: string
): Promise<DevToolsConfig> {
  const configPath = join(distDir, 'cache', DEVTOOLS_CONFIG_FILENAME)

  if (!existsSync(configPath)) {
    return enqueueConfigTask(configPath, () =>
      readDevToolsConfigUnlocked(configPath)
    )
  }

  return JSON.parse(await readFile(configPath, 'utf8'))
}
