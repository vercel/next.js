import { promises as fs } from 'fs'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'

export function setupLazyDynamicImportsTests({
  env,
}: { env?: Record<string, string> } = {}) {
  const { next } = nextTestSetup({
    files: __dirname,
    env,
  })

  async function assetsContaining(
    marker: string,
    outputDir: 'static' | 'server' = 'static'
  ): Promise<string[]> {
    const root = path.join(next.testDir, next.distDir, outputDir)
    const matches: string[] = []

    async function walk(dir: string) {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(entryPath)
        } else if (
          // The dev server may rewrite a chunk while we are walking it.
          (await fs.readFile(entryPath, 'utf8').catch(() => '')).includes(
            marker
          )
        ) {
          matches.push(entryPath)
        }
      }
    }

    await walk(root)
    return matches
  }

  return { next, assetsContaining }
}
