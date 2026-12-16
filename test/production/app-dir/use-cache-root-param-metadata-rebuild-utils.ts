import { nextTestSetup } from 'e2e-utils'

export function setupRootParamMetadataRebuild(fixtureDir: string) {
  const { next } = nextTestSetup({
    files: fixtureDir,
    skipStart: true,
  })

  async function getEntry() {
    const manifest = await next.readJSON(
      '.next/server/server-reference-manifest.json'
    )
    const entry = Object.values<any>(manifest.node).find((entry) =>
      entry.filename.endsWith('read-value.ts')
    )
    expect(entry).toBeDefined()
    return entry
  }

  async function getWorker() {
    const entry = await getEntry()
    const workers = Object.values<any>(entry.workers)
    expect(workers).toHaveLength(1)
    return workers[0]
  }

  async function getDependencies() {
    return (await getWorker()).rootParamDependencies as
      | readonly string[]
      | undefined
  }

  return { next, getEntry, getWorker, getDependencies }
}
