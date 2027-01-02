import { chunkModules } from '../../chunk-files.js'

it('does not merge small chunks without mergeSmall', async () => {
  const a = await import('./a.js')
  const b = await import('./b.js')
  expect(b.shared).toBe(a.shared)

  const chunks = chunkModules({
    shared: a.shared,
    aPrivate: a.aPrivate,
    bPrivate: b.bPrivate,
  })
  // Every set of chunk groups gets a chunk of its own, even when it is smaller than
  // minChunkSize.
  expect(chunks.map((chunk) => chunk.modules.sort()).sort()).toEqual([
    ['aPrivate'],
    ['bPrivate'],
    ['shared'],
  ])
})
