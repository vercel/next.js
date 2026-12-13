import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Sandbox } from '@vercel/agent-eval'

/** Install the same packed companion in every variant of a route-graph fixture. */
export async function installRouteGraph(sandbox: Sandbox, repo: string) {
  const tarball = 'next-route-graph.tgz'
  await sandbox.writeFiles({
    // @ts-expect-error — the sandbox accepts binary contents for package archives.
    [tarball]: readFileSync(join(repo, 'evals/.tarballs', tarball)),
  })
  const { exitCode, stderr } = await sandbox.runCommand('npm', [
    'install',
    '--save-dev',
    './' + tarball,
  ])
  if (exitCode !== 0) throw new Error(`Route graph setup failed: ${stderr}`)
}
