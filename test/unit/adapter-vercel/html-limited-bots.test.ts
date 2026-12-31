import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'
import { build as bundle } from 'esbuild'
import type { NextAdapter } from 'next'
import type { VercelConfig } from '../../../packages/adapter-vercel/src/types'

type BuildContext = Parameters<NonNullable<NextAdapter['onBuildComplete']>>[0]
type Capabilities = ReturnType<NonNullable<NextAdapter['getCapabilities']>>
const workspaceRoot = path.resolve(__dirname, '../../..')
const adapterPackageDir = path.join(workspaceRoot, 'packages/adapter-vercel')
const adapterRequire = createRequire(
  path.join(adapterPackageDir, 'package.json')
)
const dirSymlinkType = process.platform === 'win32' ? 'junction' : 'dir'
const execFileAsync = promisify(execFile)
const cases = [
  {
    name: 'the normalized default pattern',
    pattern: undefined,
    cacheComponents: true,
  },
  {
    name: 'a custom pattern',
    pattern: 'MyHTMLLimitedBot|Discordbot',
    cacheComponents: true,
  },
  {
    name: 'a pattern at the byte limit',
    pattern: 'x'.repeat(5120),
    cacheComponents: true,
  },
  {
    name: 'an oversized ASCII pattern',
    pattern: 'x'.repeat(5121),
    cacheComponents: true,
  },
  {
    name: 'an oversized UTF-8 pattern',
    pattern: `${'é'.repeat(2560)}x`,
    cacheComponents: true,
  },
  {
    name: 'a build without Cache Components',
    pattern: 'MyHTMLLimitedBot',
    cacheComponents: false,
  },
  {
    name: 'an oversized pattern without Cache Components',
    pattern: 'x'.repeat(5121),
    cacheComponents: false,
  },
]

describe.each([
  { name: 'current Next.js', packageName: 'next', supportsCapabilities: true },
  {
    name: 'older Next.js',
    packageName: 'next-legacy',
    supportsCapabilities: false,
  },
])(
  'HTML-limited bot builds ($name)',
  ({ packageName, supportsCapabilities }) => {
    const nextPackageJson = adapterRequire.resolve(
      `${packageName}/package.json`
    )
    const nextDirectory = path.dirname(nextPackageJson)
    const nextRequire = createRequire(nextPackageJson)
    const { HTML_LIMITED_BOT_UA_RE_STRING } = nextRequire(
      'next/dist/shared/lib/router/utils/is-bot'
    )
    const directories: string[] = []
    afterEach(async () => {
      await Promise.all(
        directories
          .splice(0)
          .map((directory) =>
            fs.rm(directory, { recursive: true, force: true })
          )
      )
    })

    it.each(cases)(
      'preserves compatible output for $name',
      async ({ pattern, cacheComponents }) => {
        const projectDir = await fs.mkdtemp(
          path.join(workspaceRoot, '.adapter-html-bots-')
        )
        directories.push(projectDir)
        await fs.cp(
          path.join(__dirname, 'fixtures/html-limited-bots'),
          projectDir,
          { recursive: true }
        )
        await fs.writeFile(
          path.join(projectDir, 'package.json'),
          JSON.stringify({ private: true })
        )
        const modules = path.join(projectDir, 'node_modules')
        await fs.mkdir(path.join(modules, '@vercel'), { recursive: true })
        for (const name of ['next', 'react', 'react-dom']) {
          const directory =
            name === 'next'
              ? nextDirectory
              : path.dirname(nextRequire.resolve(`${name}/package.json`))
          await fs.symlink(directory, path.join(modules, name), dirSymlinkType)
        }
        await fs.symlink(
          path.dirname(
            adapterRequire.resolve('@vercel/build-utils/package.json')
          ),
          path.join(modules, '@vercel/build-utils'),
          dirSymlinkType
        )
        await bundle({
          entryPoints: [path.join(adapterPackageDir, 'src/index.ts')],
          outfile: path.join(projectDir, 'adapter.cjs'),
          platform: 'node',
          bundle: true,
          format: 'cjs',
          external: ['./node-handler', '@vercel/build-utils', 'next', 'next/*'],
        })
        await bundle({
          entryPoints: [path.join(adapterPackageDir, 'src/node-handler.ts')],
          outfile: path.join(projectDir, 'node-handler.js'),
          platform: 'node',
          format: 'cjs',
        })
        await fs.copyFile(
          adapterRequire.resolve('source-map/lib/mappings.wasm'),
          path.join(projectDir, 'mappings.wasm')
        )
        await fs.writeFile(
          path.join(projectDir, 'record-adapter.cjs'),
          `
      const fs = require('node:fs');
      const adapterModule = require('./adapter.cjs');
      const adapter = adapterModule.default ?? adapterModule;
      let capabilityCalls = 0;
      let capabilities;
      module.exports = {
        ...adapter,
        getCapabilities(context) {
          capabilityCalls++;
          capabilities = adapter.getCapabilities(context);
          return capabilities;
        },
        onBuildComplete(context) {
          fs.writeFileSync('build-complete.json', JSON.stringify({ ...context, capabilityCalls, capabilities }));
          return adapter.onBuildComplete(context);
        },
      };
    `
        )
        await fs.writeFile(
          path.join(projectDir, 'next.config.js'),
          `
      module.exports = {
        cacheComponents: ${cacheComponents},
        env: { TEST_CACHE_COMPONENTS: ${JSON.stringify(String(cacheComponents))} },
        ${pattern === undefined ? '' : `htmlLimitedBots: new RegExp(${JSON.stringify(pattern)}),`}
        adapterPath: require.resolve('./record-adapter.cjs'),
        turbopack: { root: ${JSON.stringify(workspaceRoot)} },
        experimental: { cpus: 2 },
      };
    `
        )
        const buildEnv: NodeJS.ProcessEnv = {
          ...process.env,
          NEXT_TELEMETRY_DISABLED: '1',
        }
        if (packageName === 'next-legacy') {
          // Legacy builds use their installed bindings, independent of local
          // overrides.
          delete buildEnv.NEXT_TEST_NATIVE_DIR
          buildEnv.NEXT_TEST_NATIVE_IGNORE_LOCAL_INSTALL = 'true'
        }
        const { stderr } = await execFileAsync(
          process.execPath,
          [nextRequire.resolve('next/dist/bin/next'), 'build'],
          {
            cwd: projectDir,
            env: buildEnv,
            timeout: 120_000,
            maxBuffer: 10 * 1024 * 1024,
          }
        ).catch((error) => {
          throw new Error(`${error.stdout}\n${error.stderr}`, { cause: error })
        })

        const context: BuildContext & {
          capabilityCalls: number
          capabilities?: Capabilities
        } = JSON.parse(
          await fs.readFile(
            path.join(projectDir, 'build-complete.json'),
            'utf8'
          )
        )
        expect(context.capabilityCalls).toBe(supportsCapabilities ? 1 : 0)
        expect(
          context.outputs.appPages.find((output) => output.pathname === '/')
            ?.type
        ).toBe('APP_PAGE')
        const resolvedPattern = pattern ?? HTML_LIMITED_BOT_UA_RE_STRING
        expect(context.config.htmlLimitedBots).toBe(resolvedPattern)
        const patternBytes = Buffer.byteLength(resolvedPattern, 'utf8')
        const botPolicySupported = cacheComponents && patternBytes <= 5120
        const warningPrefix = 'The `htmlLimitedBots` regex in next.config.js'
        const warnings = stderr
          .split('\n')
          .filter((line) => line.includes(warningPrefix))
        expect(warnings).toEqual(
          supportsCapabilities && cacheComponents && !botPolicySupported
            ? [
                expect.stringMatching(
                  new RegExp(
                    `${patternBytes} UTF-8 bytes which exceeds the maximum of 5120 bytes`
                  )
                ),
              ]
            : []
        )
        if (supportsCapabilities) {
          expect(context.capabilities).toMatchObject({
            supportsHtmlLimitedBotPrerenders: botPolicySupported,
            supportsPrerenderMethodBypass: true,
          })
        } else {
          expect(context.capabilities).toBeUndefined()
        }
        const vercelConfig: VercelConfig = JSON.parse(
          await fs.readFile(
            path.join(projectDir, '.next/output/config.json'),
            'utf8'
          )
        )
        if (botPolicySupported) {
          expect(vercelConfig.afterCacheBypass).toEqual([
            {
              name: 'HTML Limited Bots',
              hasAll: [
                {
                  type: 'request.header',
                  key: 'user-agent',
                  value: { re: resolvedPattern },
                },
                {
                  type: 'cache.response.header',
                  key: 'x-next-prelude-metadata',
                  value: { eq: '0' },
                },
              ],
            },
          ])
        } else {
          expect(vercelConfig.afterCacheBypass).toBeUndefined()
        }
        const page = context.outputs.prerenders.find(
          (output) => output.pathname === '/'
        )
        expect(page).toBeDefined()
        if (!page) {
          throw new Error('Expected the App Page prerender')
        }
        const botRule = {
          type: 'header',
          key: 'user-agent',
          value: `.*(?:${resolvedPattern}).*`,
        }
        const actionRules = [
          { type: 'header', key: 'next-action' },
          {
            type: 'header',
            key: 'content-type',
            value: 'multipart/form-data;.*',
          },
        ]
        const rules = [
          ...(supportsCapabilities
            ? [{ type: 'method', value: 'POST' }]
            : actionRules),
          ...(cacheComponents && !(supportsCapabilities && botPolicySupported)
            ? [botRule]
            : []),
        ]
        expect(page.config.bypassFor).toEqual(rules)
        const serialized = JSON.parse(
          await fs.readFile(
            path.join(
              projectDir,
              '.next/output/functions/index.prerender-config.json'
            ),
            'utf8'
          )
        )
        expect(serialized.experimentalBypassFor).toEqual(rules)
        if (
          page.fallback?.initialHeaders?.['x-next-prelude-metadata'] !==
          undefined
        ) {
          expect(serialized.initialHeaders['x-next-prelude-metadata']).toBe(
            page.fallback.initialHeaders['x-next-prelude-metadata']
          )
        }
        for (const output of context.outputs.prerenders.filter((entry) =>
          entry.pathname.includes('.segments/')
        )) {
          expect(output.config.bypassFor).toBeUndefined()
        }
      },
      150_000
    )
  }
)
