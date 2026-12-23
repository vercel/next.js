import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'

const sharedApp = join(
  __dirname,
  '../../../e2e/app-dir/static-generation-adaptive/app'
)

// Windows reports SIGKILL as exit code 1 rather than a signal.
const workerKillMessage =
  process.platform === 'win32'
    ? 'Next.js static worker exited with code: 1 and signal: null'
    : 'Next.js static worker exited with code: null and signal: SIGKILL'

// Inspect the local prerender manifest and simulate crashes in both local
// worker backends. The generated HTML has its own deployable e2e suite.
describe.each([
  ['child processes', false],
  ['worker threads', true],
])('static-generation-adaptive (%s)', (_name, workerThreads) => {
  const { next } = nextTestSetup({
    files: {
      'app/layout.tsx': new FileRef(join(sharedApp, 'layout.tsx')),
      'app/page.tsx': new FileRef(join(sharedApp, 'page.tsx')),
      'app/items': new FileRef(join(sharedApp, 'items')),
      'app/crash-once': new FileRef(join(__dirname, 'app/crash-once')),
    },
    nextConfig: {
      experimental: {
        staticGenerationAdaptive: true,
        cpus: 2,
        workerThreads,
      },
    },
  })

  it('includes every generated page in the prerender manifest', async () => {
    const manifest = JSON.parse(
      await next.readFile('.next/prerender-manifest.json')
    )
    for (let i = 0; i < 60; i++) {
      expect(manifest.routes[`/items/${i}`]).toBeDefined()
    }
  })

  it('retries a page that crashed its worker', async () => {
    const $ = await next.render$('/crash-once')
    expect($('#crash-once').text()).toBe('survived')
    if (!workerThreads) {
      expect(next.cliOutput).toContain(workerKillMessage)
      expect(next.cliOutput.split(workerKillMessage)).toHaveLength(2)
    }
    // The scheduler can first notice an exit through the replacement worker.
    expect(next.cliOutput).toMatch(
      /Retrying \d+ page\(s\) from a (?:crashed|restarted) build worker one at a time: .*\/crash-once/
    )
    expect(next.cliOutput.split('adaptive crash-once stdout')).toHaveLength(2)
    expect(next.cliOutput.split('adaptive crash-once stderr')).toHaveLength(2)
  })
})
