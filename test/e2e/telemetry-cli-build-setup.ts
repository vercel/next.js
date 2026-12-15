import { nextTestSetup } from 'e2e-utils'

export function setupCliBuild() {
  // These events describe the compiler configuration, not the routes. Compile
  // one real page instead of the entire feature-usage fixture on every build.
  return nextTestSetup({
    files: {
      'pages/index.js': 'export default function Home() { return <p>Home</p> }',
    },
    skipStart: true,
    env: {
      // Keep preferences in this fixture's cache instead of sharing the user's
      // global store with concurrent copies of this suite in the flake checks.
      CI: '1',
    },
  })
}
