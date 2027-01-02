import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'turbopack.debugIds',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    it('adds debug IDs to edge server chunks', async () => {
      const dir = path.join(next.testDir, '.next', 'server', 'edge', 'chunks')
      const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.js'))
      expect(files.length).toBeGreaterThan(0)
      for (const file of files) {
        expect(await fs.readFile(path.join(dir, file), 'utf8')).toContain(
          'debugId='
        )
      }
    })
  }
)
