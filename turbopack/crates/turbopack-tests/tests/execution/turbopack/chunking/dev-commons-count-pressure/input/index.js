import { countChunksContaining, chunkModules } from '../../chunk-files.js'

it('does not merge a large shared module across consumer sets under count pressure', async () => {
  const x = await import('./x.js')
  const b = await import('./b.js')
  const as = [
    await import('./a0.js'),
    await import('./a1.js'),
    await import('./a2.js'),
    await import('./a3.js'),
    await import('./a4.js'),
  ]
  expect(b.value).toBe(x.large)
  as.forEach((a, i) => expect(a.value).toBe(x.smalls[i]))

  const values = { large: x.large, xPrivate: x.xPrivate }
  x.smalls.forEach((value, i) => (values[`small${i}`] = value))
  const chunks = chunkModules(values)

  // The large shared module is emitted once and never merged with a module of another
  // consumer set.
  const largeChunks = chunks.filter((chunk) => chunk.modules.includes('large'))
  expect(largeChunks.map((chunk) => chunk.modules)).toEqual([['large']])

  // Count pressure merges some of the small modules of different consumer sets.
  expect(
    chunks.some(
      (chunk) =>
        chunk.modules.filter((name) => name.startsWith('small')).length > 1
    )
  ).toBe(true)
})
