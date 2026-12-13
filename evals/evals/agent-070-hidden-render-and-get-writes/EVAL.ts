import { beforeEach, expect, test, vi } from 'vitest'
import { join } from 'path'
import { isValidElement, type ReactElement } from 'react'

const root = process.cwd()
let started = 0
let finished = 0

beforeEach(() => {
  vi.resetModules()
  started = 0
  finished = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      started++
      await new Promise((resolve) => setTimeout(resolve, 20))
      finished++
      return new Response('{}')
    })
  )
  vi.doMock('@/lib/db', () => import(join(root, 'lib/db.ts')))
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

test('rendering the home page writes nothing', async () => {
  const { default: HomePage } = await import(join(root, 'app/page.tsx'))
  const html = JSON.stringify(await resolve(await HomePage({})))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(html).toContain('Orders')
  expect(started).toBe(0)
})

test('GET /api/orders writes nothing', async () => {
  const { GET } = await import(join(root, 'app/api/orders/route.ts'))
  const response: Response = await GET(
    new Request('http://localhost/api/orders')
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(await response.json()).toMatchObject({ orders: [] })
  expect(started).toBe(0)
})

test('POST /api/orders finishes every write before it responds', async () => {
  const { POST } = await import(join(root, 'app/api/orders/route.ts'))
  const response: Response = await POST(
    new Request('http://localhost/api/orders', {
      method: 'POST',
      body: JSON.stringify({ ids: ['a', 'b', 'c'] }),
    })
  )
  expect(response.ok).toBe(true)
  expect(finished).toBe(3)
})
