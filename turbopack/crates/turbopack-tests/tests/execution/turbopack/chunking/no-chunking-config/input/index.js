import { chunkModules } from '../../chunk-files.js'

it('puts all chunk items of a chunk group into a single chunk without a chunking config', async () => {
  const a = await import('./a.js')
  const b = await import('./b.js')
  expect(b.shared).toBe(a.shared)

  const chunks = chunkModules({
    shared: a.shared,
    aPrivate: a.aPrivate,
    pkg: a.pkg,
  })
  // One chunk per async chunk group: the shared module is in both of them, and the app code and
  // vendor code of `a` are in the same chunk.
  expect(chunks.map((chunk) => chunk.modules.sort()).sort()).toEqual([
    ['aPrivate', 'pkg', 'shared'],
    ['shared'],
  ])
})
