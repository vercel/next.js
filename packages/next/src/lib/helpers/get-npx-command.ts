import { execSync } from 'child_process'
import { coerce, major } from 'next/dist/compiled/semver'
import { getPkgManager } from './get-pkg-manager'

export function getNpxCommand(baseDir: string) {
  const pkgManager = getPkgManager(baseDir)
  let command = 'npx --yes'
  if (pkgManager === 'pnpm') {
    command = 'pnpm --loglevel=error dlx'
  } else if (pkgManager === 'yarn') {
    try {
      const yarnVersion = execSync('yarn --version', {
        cwd: baseDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const parsed = coerce(yarnVersion)
      if (parsed && major(parsed) >= 2) {
        command = 'yarn --quiet dlx'
      }
    } catch {}
  }

  return command
}
