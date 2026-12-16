// @ts-check
import { appendFileSync } from 'node:fs'
import getChangedTests from './get-changed-tests.mjs'

function groups(tests, config) {
  const total = Math.min(tests.length, 5)
  return Array.from({ length: total }, (_, i) => ({
    ...config,
    group: `${i + 1}/${total}`,
  }))
}

const { devTests, prodTests, deployTests } = await getChangedTests()
const { deployTests: cacheTests } = await getChangedTests(
  'test/deploy-tests-manifest.json,test/cache-components-tests-manifest.json'
)

const flakes = [
  ...groups(devTests, { mode: 'dev' }),
  ...groups(prodTests, { mode: 'start' }),
]
const deploy = [
  ...groups(deployTests, { builder: 'adapter', 'cache-components': false }),
  ...groups(deployTests, { builder: 'non-adapter', 'cache-components': false }),
  ...groups(cacheTests, { builder: 'adapter', 'cache-components': true }),
]

appendFileSync(process.env.GITHUB_OUTPUT, `flakes=${JSON.stringify(flakes)}\n`)
appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${JSON.stringify(deploy)}\n`)
