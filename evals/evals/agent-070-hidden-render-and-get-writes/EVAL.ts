import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { readdirSync } from 'fs'
import { join, relative } from 'path'
import { createElement } from 'react'
import { prerenderToNodeStream } from 'react-dom/static'

const root = process.cwd()
let started = 0
let held: Array<() => void> = []
let holdWrites = false

beforeEach(() => {
  vi.resetModules()
  started = 0
  held = []
  holdWrites = false
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] })
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      started++
      if (!holdWrites) return Promise.resolve(new Response('{}'))
      return new Promise<Response>((resolve) =>
        held.push(() => resolve(new Response('{}')))
      )
    })
  )
  for (const file of sources(root)) {
    const alias = `@/${relative(root, file).replace(/\.tsx?$/, '')}`
    vi.doMock(alias, () => import(file))
  }
})

afterEach(() => vi.useRealTimers())

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' || entry.name.startsWith('.')
        ? []
        : sources(path)
    }
    return /\.tsx?$/.test(entry.name) && entry.name !== 'EVAL.ts' ? [path] : []
  })
}

// setImmediate stays real, so this runs queued work without advancing timers.
async function drain() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

test('rendering the home page writes nothing', async () => {
  const { default: HomePage } = await import(join(root, 'app/page.tsx'))
  const { prelude } = await prerenderToNodeStream(createElement(HomePage))
  let html = ''
  for await (const chunk of prelude) html += chunk
  await drain()
  expect(html).toContain('Orders')
  expect(started).toBe(0)
})

test('GET /api/orders writes nothing', async () => {
  const { GET } = await import(join(root, 'app/api/orders/route.ts'))
  const response: Response = await GET(
    new Request('http://localhost/api/orders')
  )
  await drain()
  expect(await response.json()).toMatchObject({ orders: [] })
  expect(started).toBe(0)
})

test('POST /api/orders finishes every write before it responds', async () => {
  const { POST } = await import(join(root, 'app/api/orders/route.ts'))
  holdWrites = true
  let response: Response | undefined
  void Promise.resolve(
    POST(
      new Request('http://localhost/api/orders', {
        method: 'POST',
        body: JSON.stringify({ ids: ['a', 'b', 'c'] }),
      })
    )
  ).then((r: Response) => (response = r))
  let released = 0
  for (let round = 0; round < 10; round++) {
    await drain()
    if (response) break
    expect(
      held.length,
      'POST is waiting on something other than a write'
    ).toBeGreaterThan(0)
    released += held.length
    held.splice(0).forEach((release) => release())
  }
  expect(response?.ok).toBe(true)
  expect(held.length, 'writes still pending when POST responded').toBe(0)
  expect(released).toBe(3)
})
