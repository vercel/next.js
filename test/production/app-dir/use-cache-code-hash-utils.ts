import type { NextInstance } from 'e2e-utils'

export async function getCodeHashes(
  next: NextInstance,
  pages?: string[]
): Promise<
  {
    id: string
    page: string
    codeHash?: string
    rootParamDependencies?: readonly string[]
    runtimeEnvVarsRead?: string[]
    runtimeEnvVarsExistence?: string[]
  }[]
> {
  const manifest = await next.readJSON(
    '.next/server/server-reference-manifest.json'
  )

  const hashes: {
    id: string
    page: string
    codeHash?: string
    rootParamDependencies?: readonly string[]
    runtimeEnvVarsRead?: string[]
    runtimeEnvVarsExistence?: string[]
  }[] = []
  for (const [actionId, entry] of Object.entries<any>(manifest.node)) {
    for (const [workerKey, worker] of Object.entries<any>(entry.workers)) {
      // Durability values are keyed per action by a hash of the value.
      const durability =
        worker.durability !== undefined
          ? entry.durability[worker.durability]
          : undefined
      if (worker.durability !== undefined) {
        expect(durability).toBeDefined()
      }
      if (!pages || pages.includes(workerKey)) {
        hashes.push({
          id: actionId,
          page: workerKey,
          codeHash: durability?.codeHash,
          rootParamDependencies: worker.rootParamDependencies,
          runtimeEnvVarsRead: durability?.runtimeEnvVarsRead,
          runtimeEnvVarsExistence: durability?.runtimeEnvVarsExistence,
        })
      }
    }
  }
  hashes.sort((a, b) => a.page.localeCompare(b.page))
  return hashes
}
