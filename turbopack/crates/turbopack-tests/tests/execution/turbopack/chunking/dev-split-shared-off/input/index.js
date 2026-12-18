import { chunkModules } from '../../chunk-files.js'

it('splits each chunk group on its own by path heuristics without splitShared', async () => {
  const a = await import('./a.js')
  const b = await import('./b.js')
  expect(b.shared).toBe(a.shared)

  const chunks = chunkModules({
    shared: a.shared,
    pkgBig: a.pkgBig,
    pkgSmall1: a.pkgSmall1,
    pkgSmall2: a.pkgSmall2,
  })
  expect(chunks.map((chunk) => chunk.modules.sort()).sort()).toEqual([
    // The vendor code is bigger than maxChunkSize, so it is split by package
    ['pkgBig'],
    // Packages smaller than minChunkSize are folded together
    ['pkgSmall1', 'pkgSmall2'],
    // The shared app code is in the app code chunk of both chunk groups
    ['shared'],
    ['shared'],
  ])
})
