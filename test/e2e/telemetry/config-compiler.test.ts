import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { findAllTelemetryEvents } from 'next-test-utils'

describe('config telemetry', () => {
  // These tests invoke local builds to inspect their telemetry output.
  // @force-gate start
  describe('production mode', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    // Turbopack intentionally does not support these events
    // @force-gate !turbopack
    it('emits telemetry for usage of swc', async () => {
      await fs.remove(path.join(next.testDir, 'next.config.js'))
      await fs.remove(path.join(next.testDir, 'jsconfig.json'))
      await fs.rename(
        path.join(next.testDir, 'next.config.swc'),
        path.join(next.testDir, 'next.config.js')
      )
      await fs.rename(
        path.join(next.testDir, 'jsconfig.swc'),
        path.join(next.testDir, 'jsconfig.json')
      )
      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })
      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.swc')
      )
      await fs.rename(
        path.join(next.testDir, 'jsconfig.json'),
        path.join(next.testDir, 'jsconfig.swc')
      )
      const featureUsageEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(featureUsageEvents).toEqual(
        expect.arrayContaining([
          {
            featureName: 'swcLoader',
            invocationCount: 1,
          },
          {
            featureName: 'swcRelay',
            invocationCount: 1,
          },
          {
            featureName: 'swcStyledComponents',
            invocationCount: 1,
          },
          {
            featureName: 'swcReactRemoveProperties',
            invocationCount: 1,
          },
          {
            featureName: 'swcExperimentalDecorators',
            invocationCount: 1,
          },
          {
            featureName: 'swcRemoveConsole',
            invocationCount: 1,
          },
          {
            featureName: 'swcImportSource',
            invocationCount: 0,
          },
        ])
      )
    })

    // Turbopack intentionally does not support these events
    // @force-gate !turbopack
    it('emits telemetry for usage of swc plugins', async () => {
      const originalPkg = await fs.readFile(
        path.join(next.testDir, 'package.json'),
        'utf8'
      )
      const swcPluginsPkg = await fs.readFile(
        path.join(next.testDir, 'package.swc-plugins'),
        'utf8'
      )

      // Merge the swc plugins fields into the existing package.json so we
      // keep `packageManager` and other generated fields.
      const merged = JSON.stringify({
        ...JSON.parse(originalPkg),
        ...JSON.parse(swcPluginsPkg),
      })
      await fs.writeFile(path.join(next.testDir, 'package.json'), merged)
      await fs.rename(
        path.join(next.testDir, 'next.config.swc-plugins'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.swc-plugins')
      )
      await fs.writeFile(path.join(next.testDir, 'package.json'), originalPkg)

      const pluginDetectedEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_SWC_PLUGIN_DETECTED'
      )
      expect(pluginDetectedEvents).toEqual([
        {
          pluginName: 'swc-plugin-coverage-instrument',
          pluginVersion: '0.0.6',
        },
        {
          pluginName: '@swc/plugin-relay',
          pluginVersion: '0.2.0',
        },
        {
          pluginName: '/test/absolute_path/plugin.wasm',
        },
      ])
    })

    it('emits telemetry for default React Compiler options', async () => {
      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      try {
        const event = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()

        expect(event).toMatch(/"reactCompiler": false/)
        expect(event).toMatch(/"reactCompilerCompilationMode": null/)
        expect(event).toMatch(/"reactCompilerPanicThreshold": null/)
      } catch (err) {
        require('console').error('failing cliOutput', cliOutput, err)
        throw err
      }
    })

    it('emits telemetry for enabled React Compiler', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.reactCompiler-base'),
        path.join(next.testDir, 'next.config.js')
      )

      let cliOutput: string | undefined
      try {
        const result = await next.build({
          env: { NEXT_TELEMETRY_DEBUG: '1' },
        })
        cliOutput = result.cliOutput
        const event = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()

        expect(event).toMatch(/"reactCompiler": true/)
        expect(event).toMatch(/"reactCompilerCompilationMode": null/)
        expect(event).toMatch(/"reactCompilerPanicThreshold": null/)
      } catch (err) {
        require('console').error('failing cliOutput', cliOutput, err)
        throw err
      } finally {
        await fs.rename(
          path.join(next.testDir, 'next.config.js'),
          path.join(next.testDir, 'next.config.reactCompiler-base')
        )
      }
    })

    it('emits telemetry for configured React Compiler options', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.reactCompiler-options'),
        path.join(next.testDir, 'next.config.js')
      )

      let cliOutput: string | undefined
      try {
        const result = await next.build({
          env: { NEXT_TELEMETRY_DEBUG: '1' },
        })
        cliOutput = result.cliOutput
        const event = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()

        expect(event).toMatch(/"reactCompiler": true/)
        expect(event).toMatch(/"reactCompilerCompilationMode": "annotation"/)
        expect(event).toMatch(
          /"reactCompilerPanicThreshold": "critical_errors"/
        )
      } catch (err) {
        require('console').error('failing cliOutput', cliOutput, err)
        throw err
      } finally {
        await fs.rename(
          path.join(next.testDir, 'next.config.js'),
          path.join(next.testDir, 'next.config.reactCompiler-options')
        )
      }
    })
  })
})
