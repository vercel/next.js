/* oxlint-disable import-js/no-extraneous-dependencies */
import spawn from 'cross-spawn'
import type { PackageManager } from './get-pkg-manager'

/**
 * Runs the generated project's script that fixes its files. Assumes the current
 * working directory is the project root and its dependencies are installed.
 */
export async function runFormat(
  packageManager: PackageManager,
  script: 'format' | 'lint:fix'
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(packageManager, ['run', script], { stdio: 'inherit' })

    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`the ${script} script exited with code ${code}`))
        return
      }
      resolve()
    })
  })
}
