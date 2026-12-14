import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// `experimental.cssChunking: 'strict'` and `sassOptions.functions` are only
// supported with webpack.
const webpackOnlyConfig = `
import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  sassOptions: {
    functions: {},
  },
  experimental: {
    requestInsights: true,
    cssChunking: 'strict',
  },
}

export default nextConfig
`

// The Request Insights CLI reads next.config to find the dev server's
// lockfile. It doesn't know which bundler the dev server uses, so it must
// accept options that only one bundler supports.
describe('request-insights-bundler-config', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  beforeAll(async () => {
    if (!isTurbopack) {
      await next.patchFile('next.config.ts', webpackOnlyConfig)
    }
    await next.start()
  })

  async function runRequestInsights(args: string[], turbopackEnv: string) {
    // Run the CLI without --url, so it discovers the dev server from the
    // lockfile. The CLI's environment doesn't tell it which bundler the dev
    // server uses, so it must work whether or not TURBOPACK is set.
    const result = await next.runCommand(
      ['experimental-request-insights', ...args],
      { env: { TURBOPACK: turbopackEnv } }
    )
    if (result.code !== 0) {
      throw new Error(
        `next experimental-request-insights ${args.join(' ')} exited with ${result.code}:\n${result.cliOutput}`
      )
    }
    return result.stdout
  }

  beforeAll(async () => {
    await next.render('/')
  })

  it.each([
    { name: 'without TURBOPACK', turbopackEnv: '' },
    { name: 'with TURBOPACK=1', turbopackEnv: '1' },
  ])(
    'discovers the dev server for list and get $name',
    async ({ turbopackEnv }) => {
      const requestId = await retry(async () => {
        const { requests } = JSON.parse(
          await runRequestInsights(
            ['list', '--json', '--route', '/'],
            turbopackEnv
          )
        ) as { requests: Array<{ requestId: string }> }
        expect(requests).not.toHaveLength(0)
        return requests[0].requestId
      })

      const { request } = JSON.parse(
        // Request IDs can start with `-`, so end option parsing first.
        await runRequestInsights(
          ['get', '--json', '--', requestId],
          turbopackEnv
        )
      ) as { request: { requestId: string; route: string } }
      expect(request).toMatchObject({ requestId, route: '/' })
    }
  )
})
