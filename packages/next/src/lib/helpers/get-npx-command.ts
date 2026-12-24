import { execSync } from 'child_process'
import { getPkgManager } from './get-pkg-manager'

export function getNpxCommand(baseDir: string) {
  const pkgManager = getPkgManager(baseDir)
  let command = 'npx --yes'
  if (pkgManager === 'pnpm') {
    command = 'pnpm --loglevel=error dlx'
  } else if (pkgManager === 'yarn') {
    try {
      // Yarn 1 prints help and exits 0 for `yarn dlx --help`, then fails on
      // `yarn --quiet dlx <pkg>`. Only Yarn Berry (2+) supports `yarn dlx`.
      const version = execSync('yarn --version', {
        cwd: baseDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      const major = Number.parseInt(version.split('.')[0] ?? '', 10)
      if (major >= 2) {
        command = 'yarn --quiet dlx'
      }
    } catch {}
  }

  return command
}
