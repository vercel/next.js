import { countChunksContaining, chunkModules } from '../../chunk-files.js'

it('emits a shared module once when only one sibling has a big vendor bucket', async () => {
  const a = await import('./a.js')
  const b = await import('./b.js')
  expect([a.a, b.b]).toEqual(['a', 'b'])
  expect(a.big.startsWith('big: ')).toBe(true)
  expect(a.shared).toBe(b.shared)
  expect(countChunksContaining(a.shared)).toBe(1)
  expect(countChunksContaining(a.big)).toBe(1)
})
