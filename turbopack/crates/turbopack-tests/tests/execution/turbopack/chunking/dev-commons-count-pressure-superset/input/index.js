import { chunkModules } from '../../chunk-files.js'

it('does not merge a large shared module with a smaller module of another consumer set', async () => {
  const x = await import('./x.js')
  const b = await import('./b.js')
  const c = await import('./c.js')
  const as = [
    await import('./a0.js'),
    await import('./a1.js'),
    await import('./a2.js'),
  ]
  expect(b.large).toBe(x.large)
  expect(b.small).toBe(x.small)
  expect(c.small).toBe(x.small)
  as.forEach((a, i) => expect(a.value).toBe(x.others[i]))

  const chunks = chunkModules({ large: x.large, small: x.small })
  const largeChunks = chunks.filter((chunk) => chunk.modules.includes('large'))
  expect(largeChunks.map((chunk) => chunk.modules)).toEqual([['large']])
})
