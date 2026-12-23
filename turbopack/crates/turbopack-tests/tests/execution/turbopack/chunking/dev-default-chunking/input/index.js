import { countChunksContaining, chunkModules } from '../../chunk-files.js'

it('keeps the default dev chunking without the dev commons option', async () => {
  const a = await import('./a.js')
  const b = await import('./b.js')
  const c = await import('./c.js')
  expect([a.a, b.b, c.c]).toEqual(['a', 'b', 'c'])
  expect(a.shared).toBe(b.shared)
  expect(a.shared.startsWith('shared: ')).toBe(true)
  expect(countChunksContaining(a.shared)).toBe(3)
})
