import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  exchangeVercelOidcToken,
  parseBrokerOrigin,
} from '../../scripts/storm/exchange-oidc.mjs'
import {
  computeStarterInputsHash,
  STARTER_INPUT_FILES,
} from '../../scripts/storm/prewarm-e2e.mjs'
import {
  applyPrewarmedStarter,
  buildEnv,
  parseArgs,
  toRepoRelativePath,
} from '../../scripts/storm/run-tests.mjs'
import { buildStormInvocation } from '../../scripts/storm/test.mjs'
import { nextjsReactPeerVersion } from '../lib/default-test-deps'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(root: string, relPath: string, content: string): void {
  const fullPath = path.join(root, relPath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content)
}

describe('storm starter cache invalidation', () => {
  function createFakeRepoAndStarter() {
    const root = makeTempDir('storm-starter-')
    const repoRoot = path.join(root, 'repo')
    const starterDir = path.join(root, 'starter')
    const nativeDir = path.join(root, 'native')
    const tarballPath = path.join(root, 'next.tgz')
    const manifestPath = path.join(root, 'starter.json')

    for (const relPath of STARTER_INPUT_FILES) {
      writeFile(repoRoot, relPath, `// fixture ${relPath}\n`)
    }
    fs.mkdirSync(starterDir, { recursive: true })
    fs.mkdirSync(nativeDir, { recursive: true })
    fs.writeFileSync(path.join(nativeDir, 'next-swc.linux-x64-gnu.node'), '')
    fs.writeFileSync(tarballPath, 'tarball')

    const inputsHash = computeStarterInputsHash(repoRoot)
    const manifest = {
      starterDir,
      pkgPaths: [['next', tarballPath]],
      nativeDir,
      reactVersion: nextjsReactPeerVersion,
      inputsHash,
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))

    return { root, repoRoot, starterDir, nativeDir, manifestPath, manifest }
  }

  it('reuses the starter when inputsHash, reactVersion, and artifacts match', () => {
    const fixture = createFakeRepoAndStarter()
    try {
      const env: Record<string, string> = {}
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          env,
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(true)
      expect(env.NEXT_TEST_STARTER).toBe(fixture.starterDir)
      expect(env.NEXT_TEST_NATIVE_DIR).toBe(fixture.nativeDir)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  })

  it('invalidates the starter when test/lib/create-next-install.js changes', () => {
    const fixture = createFakeRepoAndStarter()
    try {
      writeFile(
        fixture.repoRoot,
        'test/lib/create-next-install.js',
        '// modified installer\n'
      )
      const env: Record<string, string> = {}
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          env,
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)
      expect(env.NEXT_TEST_STARTER).toBeUndefined()
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  })

  it('invalidates the starter when manifest lacks inputsHash or mismatches default/override React version', () => {
    const fixture = createFakeRepoAndStarter()
    try {
      // Mismatched override React version
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          { NEXT_TEST_REACT_VERSION: '19.9.9' },
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)

      // Mismatched default React version (no NEXT_TEST_REACT_VERSION set)
      fs.writeFileSync(
        fixture.manifestPath,
        JSON.stringify({ ...fixture.manifest, reactVersion: '18.0.0' })
      )
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          {},
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)

      // Legacy manifest without inputsHash
      const { inputsHash: _omitted, ...legacyManifest } = fixture.manifest
      fs.writeFileSync(fixture.manifestPath, JSON.stringify(legacyManifest))
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          {},
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  })
})

describe('storm host path forwarding', () => {
  it('normalizes absolute host test paths to repo-relative paths for the sandbox', () => {
    const repoRoot = makeTempDir('storm-paths-')
    try {
      const testRel = 'test/e2e/sample/sample.test.ts'
      writeFile(repoRoot, testRel, 'test("ok", () => {})\n')

      const absTestPath = path.join(repoRoot, testRel)

      expect(toRepoRelativePath(absTestPath, repoRoot)).toBe(testRel)

      const regular = buildStormInvocation([absTestPath], repoRoot)
      expect(regular.finalArgs).toEqual([
        'exec',
        '--',
        'node',
        'scripts/storm/run-tests.mjs',
        testRel,
      ])

      const afterDoubleDash = buildStormInvocation(
        ['--mode', 'start', '--bundler', 'webpack', '--', absTestPath],
        repoRoot
      )
      expect(afterDoubleDash.finalArgs).toEqual([
        'exec',
        '--',
        'node',
        'scripts/storm/run-tests.mjs',
        '--mode',
        'start',
        '--bundler',
        'webpack',
        '--',
        testRel,
      ])
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  it('forwards repeated --mode flags and Storm options via yargs', () => {
    const repoRoot = makeTempDir('storm-flags-')
    try {
      const testRel = 'test/e2e/sample/sample.test.ts'
      writeFile(repoRoot, testRel, 'test("ok", () => {})\n')

      const multiMode = buildStormInvocation(
        [
          '--sandboxes',
          '4',
          '-p',
          'my-project',
          '--show-failures=false',
          '--require-snapshot',
          '--mode',
          'dev',
          '--mode',
          'start',
          '--experimental',
          testRel,
        ],
        repoRoot
      )
      expect(multiMode.finalArgs).toEqual([
        'exec',
        '--sandboxes',
        '4',
        '--project',
        'my-project',
        '--show-failures=false',
        '--require-snapshot',
        '--',
        'node',
        'scripts/storm/run-tests.mjs',
        '--group',
        '{sandbox+1}/{sandboxes}',
        '--mode',
        'dev',
        '--mode',
        'start',
        '--experimental',
        testRel,
      ])

      expect(() =>
        buildStormInvocation(['--unknown-flag', testRel], repoRoot)
      ).toThrow(/Unknown argument/)

      expect(() =>
        buildStormInvocation(['--mode', 'deploy', testRel], repoRoot)
      ).toThrow(/Invalid --mode "deploy"/)
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})

describe('storm run-tests argument parsing and env', () => {
  it('parses repeated --mode flags, deduplicates them, and sets mode/bundler env per mode', () => {
    const opts = parseArgs([
      '--mode',
      'dev',
      '--mode',
      'start',
      '--mode',
      'dev',
      '--bundler',
      'turbo',
      '-g',
      '1/4',
      'test/e2e/sample/sample.test.ts',
    ])

    expect(opts.modes).toEqual(['dev', 'start'])
    expect(opts.bundler).toBe('turbo')
    expect(opts.group).toBe('1/4')
    expect(opts.tests).toEqual(['test/e2e/sample/sample.test.ts'])

    const devEnv = buildEnv(opts, 'dev', {
      NODE_ENV: 'test',
      TURBOPACK_BUILD: '1',
    })
    expect(devEnv.NEXT_TEST_MODE).toBe('dev')
    expect(devEnv.IS_TURBOPACK_TEST).toBe('1')
    expect(devEnv.TURBOPACK_DEV).toBe('1')
    expect(devEnv.TURBOPACK_BUILD).toBeUndefined()

    const startEnv = buildEnv(opts, 'start', {
      NODE_ENV: 'test',
      TURBOPACK_DEV: '1',
    })
    expect(startEnv.NEXT_TEST_MODE).toBe('start')
    expect(startEnv.IS_TURBOPACK_TEST).toBe('1')
    expect(startEnv.TURBOPACK_BUILD).toBe('1')
    expect(startEnv.TURBOPACK_DEV).toBeUndefined()

    const webpackEnv = buildEnv({ ...opts, bundler: 'webpack' }, 'dev', {
      NODE_ENV: 'test',
      TURBOPACK_DEV: '1',
    })
    expect(webpackEnv.IS_WEBPACK_TEST).toBe('1')
    expect(webpackEnv.IS_TURBOPACK_TEST).toBeUndefined()
    expect(webpackEnv.TURBOPACK_DEV).toBeUndefined()
  })
})

describe('storm OIDC broker exchange', () => {
  it('validates broker origins strictly', () => {
    expect(
      parseBrokerOrigin('https://nextjs-storm.playground-vercel.tools')
    ).toBe('https://nextjs-storm.playground-vercel.tools')
    expect(
      parseBrokerOrigin('https://nextjs-storm.playground-vercel.tools/')
    ).toBeNull()
    expect(
      parseBrokerOrigin('http://nextjs-storm.playground-vercel.tools')
    ).toBeNull()
    expect(
      parseBrokerOrigin('https://nextjs-storm.playground-vercel.tools/api')
    ).toBeNull()
    expect(
      parseBrokerOrigin('https://nextjs-storm.playground-vercel.tools:8443')
    ).toBeNull()
    expect(parseBrokerOrigin('https://github.com')).toBeNull()
    expect(parseBrokerOrigin('https://github.com.')).toBeNull()
    expect(parseBrokerOrigin('https://sub.github.com.')).toBeNull()
    expect(parseBrokerOrigin('https://127.0.0.1')).toBeNull()
    expect(parseBrokerOrigin('https://localhost')).toBeNull()
    expect(parseBrokerOrigin('https://localhost.')).toBeNull()
    expect(parseBrokerOrigin('https://intranet.')).toBeNull()
  })

  it('fails closed on pull_request and pull_request_target events', async () => {
    for (const eventName of ['pull_request', 'pull_request_target']) {
      expect(
        await exchangeVercelOidcToken({
          env: {
            STORM_OIDC_BROKER: 'https://nextjs-storm.playground-vercel.tools',
            GITHUB_EVENT_NAME: eventName,
          },
        })
      ).toEqual({
        ok: false,
        message: expect.stringMatching(new RegExp(eventName)),
      })
    }
  })

  it('exchanges GitHub OIDC for a masked Vercel OIDC token with timeouts and retries transient broker errors', async () => {
    const masked: string[] = []
    const outputs: string[] = []
    const sleeps: number[] = []
    const requests: Array<{
      url: string
      method: string
      redirect?: string
      hasSignal: boolean
    }> = []
    let brokerAttempts = 0

    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      requests.push({
        url,
        method: init?.method ?? 'GET',
        redirect: init?.redirect,
        hasSignal: init?.signal instanceof AbortSignal,
      })

      if (url.startsWith('https://token.actions.githubusercontent.com/')) {
        return new Response(JSON.stringify({ value: 'gh-oidc-jwt' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }

      brokerAttempts += 1
      if (brokerAttempts === 1) {
        return new Response(JSON.stringify({ error: 'temporary_overload' }), {
          status: 503,
          headers: { 'content-type': 'application/json', 'retry-after': '1' },
        })
      }

      return new Response(JSON.stringify({ token: 'vercel-oidc-jwt' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const result = await exchangeVercelOidcToken({
      env: {
        STORM_OIDC_BROKER: 'https://nextjs-storm.playground-vercel.tools',
        GITHUB_EVENT_NAME: 'push',
        ACTIONS_ID_TOKEN_REQUEST_URL:
          'https://token.actions.githubusercontent.com/id?run=1',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'actions-req-token',
        GITHUB_OUTPUT: '/tmp/gh-output',
      },
      fetchImpl,
      maskSecret: (value) => masked.push(value),
      writeOutput: (_path, line) => outputs.push(line),
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    expect(result).toEqual({
      ok: true,
      token: 'vercel-oidc-jwt',
    })
    expect(masked).toEqual(['gh-oidc-jwt', 'vercel-oidc-jwt'])
    expect(outputs).toEqual(['token=vercel-oidc-jwt\n'])
    expect(sleeps).toEqual([1000])
    expect(requests).toEqual([
      {
        url: 'https://token.actions.githubusercontent.com/id?run=1&audience=https%3A%2F%2Fnextjs-storm.playground-vercel.tools',
        method: 'GET',
        redirect: 'manual',
        hasSignal: true,
      },
      {
        url: 'https://nextjs-storm.playground-vercel.tools/api/oidc-token',
        method: 'POST',
        redirect: 'manual',
        hasSignal: true,
      },
      {
        url: 'https://nextjs-storm.playground-vercel.tools/api/oidc-token',
        method: 'POST',
        redirect: 'manual',
        hasSignal: true,
      },
    ])
  })

  it('fails closed when ACTIONS_ID_TOKEN_REQUEST_URL is missing', async () => {
    const result = await exchangeVercelOidcToken({
      env: {
        STORM_OIDC_BROKER: 'https://nextjs-storm.playground-vercel.tools',
        GITHUB_EVENT_NAME: 'push',
      },
    })

    expect(result).toEqual({
      ok: false,
      message: expect.stringMatching(/id-token: write/),
    })
  })

  it('sanitizes CR/LF characters from broker error codes', async () => {
    const fetchImpl: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.startsWith('https://token.actions.githubusercontent.com/')) {
        return new Response(JSON.stringify({ value: 'gh-oidc-jwt' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({ error: 'invalid_claim\r\n::warning::injected' }),
        {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }
      )
    }

    const result = await exchangeVercelOidcToken({
      env: {
        STORM_OIDC_BROKER: 'https://nextjs-storm.playground-vercel.tools',
        GITHUB_EVENT_NAME: 'push',
        ACTIONS_ID_TOKEN_REQUEST_URL:
          'https://token.actions.githubusercontent.com/id?run=1',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'actions-req-token',
      },
      fetchImpl,
      maskSecret: () => {},
    })

    expect(result).toEqual({
      ok: false,
      message:
        'Vercel OIDC broker exchange failed (HTTP 403, error=invalid_claim ::warning::injected).',
    })
    expect(result.ok ? '' : result.message).not.toMatch(/[\r\n]/)
  })
})
