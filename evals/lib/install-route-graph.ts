import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Sandbox } from '@vercel/agent-eval'

/** Stage the same private preview and local companion for all skill variants. */
export async function installRouteGraph(sandbox: Sandbox, repo: string) {
  const dir = process.env.NEXT_EVAL_TURBOGRAPH_DIR
  if (!dir)
    throw new Error(
      'Set NEXT_EVAL_TURBOGRAPH_DIR to the 0.10.0 Linux x64 package artifacts.'
    )

  const adapter = '.eval-packages/next-route-graph'
  const files: Record<string, string> = {}
  for (const name of ['package.json', 'index.js', 'cli.js']) {
    files[`${adapter}/${name}`] = readFileSync(
      join(repo, 'packages/next-route-graph', name),
      'utf8'
    )
  }
  const packages = ['vercel-turbograph', 'vercel-turbograph-linux-x64'].map(
    (pkg) => `${pkg}-0.10.0.tgz`
  )
  for (const name of packages) {
    // @ts-expect-error — the Sandbox implementation accepts binary file contents.
    files[`.eval-packages/${name}`] = readFileSync(join(dir, name))
  }
  await sandbox.writeFiles(files)
  const result = await sandbox.runCommand('npm', [
    'install',
    '--save-dev',
    `./${adapter}`,
    ...packages.map((name) => `./.eval-packages/${name}`),
  ])
  if (result.exitCode !== 0)
    throw new Error(`Route graph setup failed: ${result.stderr}`)
}
