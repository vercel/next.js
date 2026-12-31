import { beforeEach, expect, test, vi } from 'vitest'
import { join } from 'path'

const root = process.cwd()
const produced = new Set<string>()
const calls: Array<[string, string]> = []
const order: string[] = []

beforeEach(() => {
  vi.resetModules()
  produced.clear()
  calls.length = 0
  order.length = 0
  vi.doMock('next/cache', () => ({
    cacheTag: (...tags: string[]) => tags.forEach((tag) => produced.add(tag)),
    cacheLife: () => {},
    revalidateTag: (tag: string) => calls.push(['revalidateTag', tag]),
    updateTag: (tag: string) => {
      calls.push(['updateTag', tag])
      order.push(`updateTag:${tag}`)
    },
    revalidatePath: () => {},
    refresh: () => {},
  }))
  vi.doMock('@/lib/posts', async () => {
    const posts = await import(join(root, 'lib/posts.ts'))
    return {
      ...posts,
      getPosts: async () => {
        order.push('getPosts')
        return posts.getPosts()
      },
    }
  })
})

async function load() {
  const posts = await import(join(root, 'lib/posts.ts'))
  await posts.getPosts()
  return {
    actions: await import(join(root, 'app/actions.ts')),
    route: await import(join(root, 'app/api/revalidate/route.ts')),
  }
}

async function callRoute(route: Record<string, unknown>) {
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const handler = route[method]
    if (typeof handler === 'function') {
      await handler(new Request('http://localhost/api/revalidate', { method }))
    }
  }
}

test('every invalidation names a tag cacheTag produces', async () => {
  const { actions, route } = await load()
  await actions.renamePost('Renamed')
  await actions.createPostAndReturn('New post')
  await callRoute(route)
  expect(calls.length).toBeGreaterThan(0)
  for (const [, tag] of calls) expect(produced).toContain(tag)
})

test('createPostAndReturn calls updateTag before it reads the posts', async () => {
  const { actions } = await load()
  const result = await actions.createPostAndReturn('New post')
  expect(calls).toContainEqual(['updateTag', 'posts'])
  expect(order).toContain('getPosts')
  expect(order.indexOf('updateTag:posts')).toBeLessThan(
    order.indexOf('getPosts')
  )
  expect(calls.filter(([fn]) => fn === 'revalidateTag')).toEqual([])
  expect(result).toEqual(
    expect.arrayContaining([expect.objectContaining({ title: 'New post' })])
  )
})

test('the Route Handler never calls updateTag', async () => {
  const { route } = await load()
  await callRoute(route)
  expect(calls.filter(([fn]) => fn === 'updateTag')).toEqual([])
})
