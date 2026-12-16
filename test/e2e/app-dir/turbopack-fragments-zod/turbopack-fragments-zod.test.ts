import { nextTestSetup } from 'e2e-utils'
import { readFile, stat } from 'fs/promises'
import { dirname, join } from 'path'

describe('turbopack-fragments-zod', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    dependencies: { zod: '4.3.6' },
  })

  it('parses a string schema', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('valid')
  })

  it('parses a number schema', async () => {
    const $ = await next.render$('/number')
    expect($('p').text()).toBe('42')
  })

  it('retains an escaping namespace', async () => {
    const $ = await next.render$('/all')
    expect($('p').text().split(',')).toEqual(
      expect.arrayContaining(['string', 'number', 'object'])
    )
  })

  // Deployment does not expose local traces; all routes are rendered above in every mode.
  // @force-gate start && turbopack
  it('keeps the narrow routes Zod chunks below the escaping-namespace baseline', async () => {
    async function measureZodBytes(entry: string) {
      const page = join(next.testDir, '.next/server/app', entry)
      const trace: { files: string[] } = JSON.parse(
        await readFile(`${page}.nft.json`, 'utf8')
      )
      const chunks = trace.files.filter(
        (file) =>
          file.replace(/\\/g, '/').includes('/chunks/') && file.endsWith('.js')
      )
      let totalBytes = 0
      for (const file of chunks) {
        const chunk = join(dirname(page), file)
        const map: {
          sources?: string[]
          sections?: Array<{ map?: { sources?: string[] } }>
        } = JSON.parse(await readFile(`${chunk}.map`, 'utf8'))
        const sources = map.sections
          ? map.sections.flatMap((section) => section.map?.sources ?? [])
          : (map.sources ?? [])
        if (
          sources.some((source) => source.replace(/\\/g, '/').includes('/zod/'))
        ) {
          totalBytes += (await stat(chunk)).size
        }
      }
      return totalBytes
    }

    const allBytes = await measureZodBytes('all/page.js')
    const stringBytes = await measureZodBytes('page.js')
    const numberBytes = await measureZodBytes('number/page.js')

    expect(allBytes).toBeGreaterThan(0)
    expect(stringBytes).toBeGreaterThan(0)
    expect(numberBytes).toBeGreaterThan(0)
    expect(stringBytes).toBeLessThan(allBytes * 0.5)
    expect(numberBytes).toBeLessThan(allBytes * 0.5)
  })
})
