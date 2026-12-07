// `pnpm build-all` builds the addon for the host, into packages/next/native/. In CI, the native
// build matrix is meant to build it, as it does @next/swc (not wired up yet). The
// script isn't called `build-native-release`, which the matrix runs in every package.
import { execSync } from 'child_process'

if (process.env.CI) {
  console.log('Skipping the native imports addon build in CI')
} else {
  execSync('pnpm run build-native', { stdio: 'inherit' })
}
