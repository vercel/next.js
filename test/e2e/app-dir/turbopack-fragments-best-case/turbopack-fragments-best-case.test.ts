import { FileRef, nextTestSetup } from 'e2e-utils'
import { readdir, readFile, stat } from 'fs/promises'
import { dirname, join } from 'path'
import { createFeatureFiles } from './create-features'

describe('turbopack-fragments-best-case', () => {
  const { next } = nextTestSetup({
    files: {
      app: new FileRef(join(__dirname, 'app')),
      'next.config.ts': new FileRef(join(__dirname, 'next.config.ts')),
      ...createFeatureFiles(),
    },
  })

  it.each(Array.from({ length: 16 }, (_, i) => i))(
    'renders independent feature %i',
    async (i) => {
      const $ = await next.render$(`/feature-${i}`)
      expect($('#feature-result')).toHaveLength(1)
      expect($('#feature-result').text()).toMatch(new RegExp(`^feature-${i}:`))
    }
  )

  it('renders the all-features control', async () => {
    const $ = await next.render$('/all')
    expect($('#feature-result')).toHaveLength(1)
    expect($('#feature-result').text().split('|')).toHaveLength(16)
  })

  it('renders a static namespace member', async () => {
    const $ = await next.render$('/namespace')
    expect($('#feature-result')).toHaveLength(1)
    expect($('#feature-result').text()).toMatch(/^feature-0:/)
  })

  // Chunk artifacts are unavailable on deployments; rendering is tested in every mode above.
  // @force-gate start && turbopack
  it('emits one small chunk per independent feature', async () => {
    const directory = join(next.testDir, '.next/server/chunks/ssr')
    const files = (await readdir(directory)).filter(
      (file) => file.includes('lib_features_ts') && file.endsWith('.js')
    )
    expect(files).toHaveLength(16)
    for (const file of files) {
      const chunk = join(directory, file)
      expect((await stat(chunk)).size).toBeLessThan(20_000)
      const map: {
        sources?: string[]
        sections?: Array<{ map?: { sources?: string[] } }>
      } = JSON.parse(await readFile(`${chunk}.map`, 'utf8'))
      const sources = map.sections
        ? map.sections.flatMap((section) => section.map?.sources ?? [])
        : (map.sources ?? [])
      expect(
        sources.filter((source) =>
          /\/lib\/data-\d+\.ts$/.test(source.replace(/\\/g, '/'))
        )
      ).toHaveLength(1)
    }
  })

  // Chunk artifacts are unavailable on deployments; rendering is tested in every mode above.
  // @force-gate start && turbopack
  it('narrows the static namespace route to a single feature chunk', async () => {
    async function tracedDataFiles(entry: string) {
      const page = join(next.testDir, '.next/server/app', entry)
      const trace: { files: string[] } = JSON.parse(
        await readFile(`${page}.nft.json`, 'utf8')
      )
      const chunks = trace.files.filter(
        (file) =>
          file.replace(/\\/g, '/').includes('/chunks/') && file.endsWith('.js')
      )
      const dataFiles = new Set<string>()
      for (const file of chunks) {
        const chunk = join(dirname(page), file)
        const map: {
          sources?: string[]
          sections?: Array<{ map?: { sources?: string[] } }>
        } = JSON.parse(await readFile(`${chunk}.map`, 'utf8'))
        const sources = map.sections
          ? map.sections.flatMap((section) => section.map?.sources ?? [])
          : (map.sources ?? [])
        for (const source of sources) {
          const match = source
            .replace(/\\/g, '/')
            .match(/\/(lib\/data-\d+\.ts)$/)
          if (match) {
            dataFiles.add(match[1])
          }
        }
      }
      return Array.from(dataFiles).sort()
    }

    expect(await tracedDataFiles('namespace/page.js')).toEqual([
      'lib/data-0.ts',
    ])
    expect(await tracedDataFiles('all/page.js')).toHaveLength(16)
  })
})
