import { describeInstant, type Instant } from './next-check-instant'

function instant(waiting: Instant['waiting']): Instant {
  return {
    from: '/',
    link: true,
    changed: true,
    shell: 'Loading',
    screenshot: '.next/dev/next-check/shop.png',
    waiting,
  }
}

const part = (content: string, ms: number, name: string) => ({
  content,
  fallback: '',
  ms,
  on: [{ name, ms, source: `app/${name}.ts:1` }],
})

describe('describeInstant', () => {
  it('says once what many parts of a page wait for', () => {
    const { summary, lines } = describeInstant(
      instant(
        Array.from({ length: 8 }, (_, i) => part(`Card ${i}`, i + 1, 'fetch'))
      )
    )
    expect(summary).toContain('8 parts that come later')
    expect(lines.filter((line) => line.startsWith('Comes later'))).toEqual([
      'Comes later: "Card 7"; "Card 6"; "Card 5"; and 5 more. They wait up to 8 ms, for fetch (app/fetch.ts:1).',
    ])
  })

  it('prints what takes longest, and says how much it leaves out', () => {
    const { lines } = describeInstant(
      instant(
        Array.from({ length: 5 }, (_, i) =>
          part(`Card ${i}`, i + 1, `source${i}`)
        )
      )
    )
    const later = lines.filter((line) => line.startsWith('Comes later'))
    expect(later).toHaveLength(3)
    expect(later[0]).toContain('"Card 4"')
    expect(lines).toContain('2 more parts come later. --json lists all.')
  })
})
