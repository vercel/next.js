import execa from 'execa'
import { mkdirSync, writeFileSync } from 'fs'
import { delimiter, join } from 'path'
import { spawn } from 'child_process'
import { fetchViaHTTP, findPort, killApp } from 'next-test-utils'
import webdriver from 'next-webdriver'
import { getPreferencesDir } from './lib/utils'
import {
  resolveTestPkgPaths,
  serializeTestPkgPathsEnv,
} from './lib/test-pkg-paths'

export const CNA_PATH = require.resolve('create-next-app/dist/index.js')

/**
 * Resolves the path to the packed `next` tarball. Uses NEXT_TEST_PKG_PATHS
 * when available (set by run-tests.js), otherwise finds packed.tgz files
 * directly from the repo packages/ directory.
 */
export function resolveNextTgzFilename(): string {
  const pkgPaths = resolveTestPkgPaths()
  const tarballPath = pkgPaths?.get('next')

  if (!tarballPath) {
    throw new Error(
      `Could not find packed "next" tarball. ` +
        `Run "pnpm turbo run pack-for-isolated-tests" first, ` +
        `or run this test via "node run-tests.js".`
    )
  }

  return tarballPath
}
export const EXAMPLE_REPO = 'https://github.com/vercel/next.js/tree/canary'
export const EXAMPLE_PATH = 'examples/basic-css'
export const FULL_EXAMPLE_PATH = `${EXAMPLE_REPO}/${EXAMPLE_PATH}`
export const DEFAULT_FILES = [
  '.gitignore',
  'package.json',
  'app/page.tsx',
  'app/layout.tsx',
  'node_modules/next',
]

export const run = async (
  args: string[],
  nextJSVersion: string,
  options:
    | execa.Options
    | {
        cwd?: string
        reject?: boolean
        env?: Record<string, string>
      }
) => {
  return execa('node', [CNA_PATH].concat(args), {
    // tests with options.reject false are expected to exit(1) so don't inherit;
    // close stdin for non-interactive runs so unexpected fallback prompts
    // fail fast instead of hanging until the Jest timeout.
    stdio:
      options.reject === false ||
      ('input' in options && options.input !== undefined)
        ? 'pipe'
        : ['ignore', 'inherit', 'inherit'],
    ...options,
    env: {
      ...process.env,
      // CNA detects the package manager from `npm_config_user_agent`. CI
      // runs jest directly (no `npm_config_user_agent` set) so CNA falls
      // back to npm. Locally the test runs under pnpm, which would make
      // CNA use pnpm and produce a `.pnpm`-based `node_modules/` that
      // doesn't survive being copied into the isolated test directory.
      // Clear the variable to mirror CI behavior across environments.
      npm_config_user_agent: undefined,
      // Give real `npm install` calls extra fetch retries so transient registry
      // `ECONNRESET` aborts on CI don't fail the suite immediately.
      npm_config_fetch_retries: '5',
      npm_config_fetch_retry_mintimeout: '2000',
      npm_config_fetch_retry_maxtimeout: '15000',
      // Forward all packed workspace tarballs so CNA can install siblings
      // (`next-rspack`, `eslint-config-next`, ...) from their own tarballs
      // when running tests directly (without `run-tests.js`).
      NEXT_TEST_PKG_PATHS: serializeTestPkgPathsEnv(),
      ...options.env,
      NEXT_PRIVATE_TEST_CONFIG_DIR: getPreferencesDir(options.cwd),
      NEXT_PRIVATE_TEST_VERSION: nextJSVersion,
    },
  })
}

// For --skip-install tests: give the scaffold a known pnpm on PATH,
// independently of the version reported by the dlx launcher.
export function pnpmTestEnv(cwd: string, version: string) {
  const bin = join(cwd, 'bin')
  mkdirSync(bin)
  const windows = process.platform === 'win32'
  writeFileSync(
    join(bin, windows ? 'pnpm.cmd' : 'pnpm'),
    windows ? `@echo ${version}\r\n` : `#!/bin/sh\necho ${version}\n`,
    { mode: 0o755 }
  )
  return {
    PATH: [bin, process.env.PATH].join(delimiter),
    npm_config_user_agent: 'pnpm/11.0.0 npm/? node/v24.0.0',
  }
}

export const command = (cmd: string, args: string[]) =>
  execa(cmd, args, {
    stdio: 'inherit',
    env: { ...process.env },
  })

export async function tryNextDev({
  cwd,
  projectName,
  isApp = true,
  isApi = false,
  isEmpty = false,
  tailwind = false,
}: {
  cwd: string
  projectName: string
  isApp?: boolean
  isApi?: boolean
  isEmpty?: boolean
  tailwind?: boolean
}) {
  // The caller wraps this in `useTempDir`, so `cwd` (and the CNA project
  // inside it) is already an isolated temp directory that gets removed
  // after the test. Running `next build`/`next start` directly inside it
  // is safe — `.next/` artifacts are cleaned up with the temp dir.
  const dir = join(cwd, projectName)

  // CNA installs `eslint-config-next` from the same `packed.tgz` path as
  // `next` (both come from `NEXT_PRIVATE_TEST_VERSION`), which causes npm to
  // unpack next's tarball into `node_modules/eslint-config-next` and to
  // create a `node_modules/.bin/next` shim pointing at that copy. Invoke
  // next's bin directly so webpack loaders resolve under `node_modules/next`.
  const nextBin = join(dir, 'node_modules/next/dist/bin/next')

  const buildResult = await execa('node', [nextBin, 'build'], {
    cwd: dir,
    stdio: 'inherit',
    env: { ...process.env },
    reject: false,
  })
  expect(buildResult.exitCode).toBe(0)

  const port = await findPort()
  const server = spawn(
    'node',
    [nextBin, 'start', '-p', String(port), '-H', '127.0.0.1'],
    {
      cwd: dir,
      env: { ...process.env, HOSTNAME: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )

  // Freshly installed CNA projects (with tailwind, eslint plugins, etc.)
  // can take well over the default 10s to boot `next start`, especially
  // under webpack where the built output is larger. Give them generous
  // headroom so these tests aren't flaky on loaded CI machines.
  const startServerTimeout = 60_000

  let browser: Awaited<ReturnType<typeof webdriver>> | undefined

  try {
    await new Promise<void>((resolve, reject) => {
      const onTimeout = setTimeout(() => {
        reject(
          new Error(
            `next start did not become ready within ${startServerTimeout}ms`
          )
        )
      }, startServerTimeout)

      const onReady = () => {
        clearTimeout(onTimeout)
        resolve()
      }

      const handleData = (chunk: Buffer) => {
        const msg = chunk.toString()
        process.stdout.write(msg)
        if (/- Local:|Ready in|✓ Ready/i.test(msg)) {
          onReady()
        }
      }

      server.stdout!.on('data', handleData)
      server.stderr!.on('data', (chunk: Buffer) => {
        process.stderr.write(chunk.toString())
      })
      server.on('exit', (code) => {
        clearTimeout(onTimeout)
        reject(
          new Error(`next start exited before becoming ready (code=${code})`)
        )
      })
    })

    // The webpack test matrix forces generated apps to build with webpack,
    // but create-next-app only exposes Turbopack and Rspack as bundler choices.
    // Only assert rendered Tailwind styles when the generated bundler matches
    // the test bundler.
    if (tailwind && !process.env.IS_WEBPACK_TEST) {
      browser = await webdriver(port, '/')
      expect(await browser.elementByCss('main').getComputedCss('display')).toBe(
        'flex'
      )
    }

    const res = await fetchViaHTTP(port, '/')
    if (isEmpty || isApi) {
      expect(await res.text()).toContain('Hello world!')
    } else {
      const responseText = await res.text()
      // The filename in the intro line is wrapped in a `<code>` element, so
      // strip HTML tags and collapse whitespace before matching the copy.
      const textContent = responseText
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
      const hasAppRouterText =
        textContent.includes('To get started, edit the page.tsx file.') ||
        textContent.includes('To get started, edit the page.js file.')
      const hasPagesRouterText =
        textContent.includes('To get started, edit the index.tsx file.') ||
        textContent.includes('To get started, edit the index.js file.')
      expect(hasAppRouterText || hasPagesRouterText).toBe(true)
    }
    expect(res.status).toBe(200)

    if (!isApp && !isEmpty) {
      const apiRes = await fetchViaHTTP(port, '/api/hello')
      expect(await apiRes.json()).toEqual({ name: 'John Doe' })
      expect(apiRes.status).toBe(200)
    }
  } finally {
    await browser?.close()
    await killApp(server).catch(() => {})
  }
}

export {
  createNextApp,
  getPreferencesDir,
  projectFilesShouldExist,
  projectFilesShouldNotExist,
  projectShouldHaveNoGitChanges,
  shouldBeTemplateProject,
  shouldBeJavascriptProject,
  shouldBeTypescriptProject,
} from './lib/utils'
export { useTempDir } from '../../lib/use-temp-dir'
