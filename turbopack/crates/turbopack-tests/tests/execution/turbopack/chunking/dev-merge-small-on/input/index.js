import { chunkModules } from '../../chunk-files.js'

it('merges small chunks with mergeSmall', async () => {
  const a = await import('./a.js')
  const b = await import('./b.js')
  expect(b.shared).toBe(a.shared)

  const chunks = chunkModules({
    shared: a.shared,
    aPrivate: a.aPrivate,
    bPrivate: b.bPrivate,
  })
  // Fewer chunks than sets of chunk groups
  expect(chunks.length).toBeGreaterThanOrEqual(1)
  expect(chunks.length).toBeLessThan(3)
})
