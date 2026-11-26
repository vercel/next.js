// `pnpm build-all` builds the addon for the host, into packages/next/native/. In CI, the native
// build jobs build it next to @next/swc.
import { execSync } from 'child_process'

if (process.env.CI) {
  console.log('Skipping the native imports addon build in CI')
} else {
  execSync('pnpm run build-native', { stdio: 'inherit' })
}
