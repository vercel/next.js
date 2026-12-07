import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// `experimental.cssChunking: 'strict'` is only supported with webpack.
const webpackOnlyConfig = `
import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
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

  async function runRequestInsights(args: string[]) {
    // Run the CLI like a user would: without a bundler environment variable
    // and without --url, so it discovers the dev server from the lockfile.
    const result = await next.runCommand(
      ['experimental-request-insights', ...args],
      { env: { TURBOPACK: '' } }
    )
    if (result.code !== 0) {
      throw new Error(
        `next experimental-request-insights ${args.join(' ')} exited with ${result.code}:\n${result.cliOutput}`
      )
    }
    return result.stdout
  }

  it('discovers the dev server for list and get', async () => {
    await next.render('/')

    const requestId = await retry(async () => {
      const { requests } = JSON.parse(
        await runRequestInsights(['list', '--json', '--route', '/'])
      ) as { requests: Array<{ requestId: string }> }
      expect(requests).not.toHaveLength(0)
      return requests[0].requestId
    })

    const { request } = JSON.parse(
      await runRequestInsights(['get', requestId, '--json'])
    ) as { request: { requestId: string; route: string } }
    expect(request).toMatchObject({ requestId, route: '/' })
  })
})
