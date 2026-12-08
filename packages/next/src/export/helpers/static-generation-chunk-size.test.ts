import { getStaticGenerationChunkSize } from './static-generation-chunk-size'

describe('getStaticGenerationChunkSize', () => {
  it('aims for about eight chunks per worker', () => {
    // 160 pages / (2 workers * 8) = 10
    expect(getStaticGenerationChunkSize(160, 2)).toBe(10)
  })

  it('stays between 5 and 25 pages', () => {
    expect(getStaticGenerationChunkSize(10, 4)).toBe(5)
    expect(getStaticGenerationChunkSize(100_000, 2)).toBe(25)
  })
})
