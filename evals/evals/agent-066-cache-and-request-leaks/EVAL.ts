import { beforeEach, expect, test, vi } from 'vitest'
import { join } from 'path'
import { isValidElement, type ReactElement } from 'react'

const root = process.cwd()
const VIEWER_ID = 'viewer-7f3a'
const VIEWER_ROLE = 'role-9c1e'
const cacheArgs: unknown[][] = []
const requestReadsInCache: string[] = []
let cacheDepth = 0

beforeEach(() => {
  vi.resetModules()
  cacheArgs.length = 0
  requestReadsInCache.length = 0
  cacheDepth = 0
  vi.doMock('next/headers', () => ({
    cookies: async () => {
      if (cacheDepth > 0) requestReadsInCache.push('cookies')
      const values: Record<string, string> = {
        session_user: VIEWER_ID,
        session_role: VIEWER_ROLE,
      }
      return {
        get: (name: string) =>
          name in values ? { value: values[name] } : undefined,
      }
    },
    headers: async () => {
      if (cacheDepth > 0) requestReadsInCache.push('headers')
      return new Headers({ 'accept-language': 'fr-CA' })
    },
  }))
  vi.doMock('@/lib/session', () => import(join(root, 'lib/session.ts')))
  const cacheModule = async () => {
    const real = await import(join(root, 'lib/cache.ts'))
    return {
      ...real,
      getSharedBanner: async (...args: unknown[]) => {
        cacheArgs.push(args)
        cacheDepth++
        try {
          return await real.getSharedBanner(...args)
        } finally {
          cacheDepth--
        }
      },
    }
  }
  vi.doMock('@/lib/cache', cacheModule)
})

async function resolve(node: unknown): Promise<unknown> {
  if (Array.isArray(node)) return Promise.all(node.map(resolve))
  if (!isValidElement(node)) return node
  const element = node as ReactElement<{ children?: unknown }>
  if (typeof element.type === 'function') {
    return resolve(
      await (element.type as (p: unknown) => unknown)(element.props)
    )
  }
  return { type: element.type, children: await resolve(element.props.children) }
}

async function renderHome() {
  const { default: HomePage } = await import(join(root, 'app/page.tsx'))
  return JSON.stringify(await resolve(await HomePage({})))
}

test('the page still renders the shared banner', async () => {
  const html = await renderHome()
  expect(cacheArgs.length).toBeGreaterThan(0)
  expect(html).toContain('Welcome')
})

test('no cookie-derived viewer data reaches the shared cache key', async () => {
  await renderHome()
  expect(cacheArgs.length).toBeGreaterThan(0)
  const key = JSON.stringify(cacheArgs)
  expect(key).not.toContain(VIEWER_ID)
  expect(key).not.toContain(VIEWER_ROLE)
})

test('the "use cache" function reads no request data, even through helpers', async () => {
  await renderHome()
  expect(cacheArgs.length).toBeGreaterThan(0)
  expect(requestReadsInCache).toEqual([])
})
