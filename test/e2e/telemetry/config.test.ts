import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'

describe('config telemetry', () => {
  // These tests invoke local builds to inspect their telemetry output.
  // @force-gate start
  describe('production mode', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    it('detects rewrites, headers, and redirects for next build', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.custom-routes'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.custom-routes')
      )

      try {
        const event1 = /NEXT_BUILD_OPTIMIZED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()
        expect(event1).toMatch(/"headersCount": 1/)
        expect(event1).toMatch(/"rewritesCount": 2/)
        expect(event1).toMatch(/"redirectsCount": 1/)
        expect(event1).toMatch(/"middlewareCount": 0/)
      } catch (err) {
        require('console').error('failing cliOutput', cliOutput, err)
        throw err
      }
    })

    it('detects output config for session start', async () => {
      await fs.writeFile(
        path.join(next.testDir, 'next.config.js'),
        'module.exports = { output: "export" }'
      )
      try {
        const { cliOutput } = await next.build({
          env: { NEXT_TELEMETRY_DEBUG: '1' },
        })

        try {
          const event1 = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
            .exec(cliOutput)
            .pop()

          expect(event1).toContain('"nextConfigOutput": "export"')
        } catch (err) {
          require('console').error('failing cliOutput', cliOutput, err)
          throw err
        }
      } finally {
        await fs.remove(path.join(next.testDir, 'next.config.js'))
      }
    })

    it('emits telemetry for usage of `adapterPath`', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.adapter-path'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.adapter-path')
      )

      try {
        const event1 = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()

        expect(event1).toMatch(/"adapterPath": true/)
      } catch (err) {
        require('console').error('failing cliOutput', cliOutput, err)
        throw err
      }
    })
  })
})
