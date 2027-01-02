import { EventEmitter } from 'events'
import { join, resolve } from 'path'
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'fs/promises'
import * as Log from 'next/dist/build/output/log'
import cliSelect from 'next/dist/compiled/cli-select'
import { spawnNextUpgrade } from 'next/dist/cli/next-upgrade'
import { findDir } from 'next/dist/lib/find-pages-dir'
import { getProjectDir } from 'next/dist/lib/get-project-dir'
import { getHarnessModels } from 'next/dist/lib/upgrade/model-discovery'
import { handoffUpgrade } from 'next/dist/lib/upgrade/harness'
import { prepareUpgrade } from 'next/dist/lib/upgrade/prepare-upgrade'
import {
  queryReleaseMetadata,
  readReleaseAgePolicy,
} from 'next/dist/lib/upgrade/release-age'
import { resolveCanaryVersion } from 'next/dist/lib/upgrade/resolve-canary-version'
import loadConfig from 'next/dist/server/config'
import { normalizeConfig } from 'next/dist/server/config-shared'
import { PHASE_PRODUCTION_BUILD } from 'next/dist/shared/lib/constants'
import { getAgentName } from 'next/dist/telemetry/agent-name'
import { Telemetry } from 'next/dist/telemetry/storage'

jest.mock('fs/promises', () => ({
  access: jest.fn(),
  cp: jest.fn(),
  mkdir: jest.fn(),
  mkdtemp: jest.fn(),
  readFile: jest.fn(),
  rm: jest.fn(),
  stat: jest.fn(),
  writeFile: jest.fn(),
}))
jest.mock('next/dist/build/spinner', () => ({
  __esModule: true,
  default: jest.fn(),
}))
jest.mock('next/dist/build/output/log', () => ({
  bootstrap: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}))
jest.mock('next/dist/compiled/cli-select', () => ({
  __esModule: true,
  default: jest.fn(),
}))
jest.mock('next/dist/compiled/cross-spawn', () =>
  Object.assign(jest.fn(), { sync: jest.fn() })
)
jest.mock('next/dist/lib/find-pages-dir', () => ({
  findDir: jest.fn(),
}))
jest.mock('next/dist/lib/get-project-dir', () => ({
  getProjectDir: jest.fn(),
}))
// Directories the CLI asked for a package runner, which can probe a package
// manager.
const mockNpxCommandDirs: string[] = []
jest.mock('next/dist/lib/helpers/get-npx-command', () => ({
  getNpxCommand: (directory: string) => {
    mockNpxCommandDirs.push(directory)
    return 'npx'
  },
}))
jest.mock('next/dist/lib/picocolors', () => ({
  bold: (text: string) => text,
  cyan: (text: string) => text,
  dim: (text: string) => text,
}))
jest.mock('next/dist/lib/upgrade/model-discovery', () => ({
  getHarnessModels: jest.fn(),
}))
jest.mock('next/dist/lib/upgrade/prepare-upgrade', () => ({
  prepareUpgrade: jest.fn(),
}))
jest.mock('next/dist/lib/upgrade/release-age', () => ({
  readReleaseAgePolicy: jest.fn(),
  queryReleaseMetadata: jest.fn(),
}))
jest.mock('next/dist/lib/upgrade/resolve-canary-version', () => ({
  resolveCanaryVersion: jest.fn(),
}))
jest.mock('next/dist/server/config', () => ({
  __esModule: true,
  default: jest.fn(),
}))
jest.mock('next/dist/server/config-shared', () => ({
  normalizeConfig: jest.fn(),
}))
jest.mock('next/dist/telemetry/agent-name', () => ({
  getAgentName: jest.fn(),
}))
jest.mock('next/dist/telemetry/storage', () => ({
  Telemetry: jest.fn(),
}))
const createSpinner = require('next/dist/build/spinner').default as jest.Mock
const crossSpawn = require('next/dist/compiled/cross-spawn') as jest.Mock & {
  sync: jest.Mock
}
const cliVersion: string = require('next/package.json').version
const restoreDescriptors: Array<() => void> = []

function normalizedBootstrapCalls(): string[][] {
  return jest.mocked(Log.bootstrap).mock.calls.map(([message]) => [
    String(message)
      .replace(/\\+/g, '/')
      // Run IDs are intentionally unique; keep prompt snapshots stable.
      .replace(
        /report-agent-upgrade [0-9a-f-]{36}/g,
        'report-agent-upgrade <run-id>'
      )
      .replaceAll(
        `next@${cliVersion} internal report-agent-upgrade`,
        'next@<cli-version> internal report-agent-upgrade'
      ),
  ])
}

function expectedHarnessPath(name: string): string {
  const extension =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)[0]
      : ''
  return resolve('/agents', `${name}${extension}`)
}

function normalizedFileWriteCalls() {
  return jest
    .mocked(writeFile)
    .mock.calls.map(([path, ...args]) => [
      String(path).replace(/\\+/g, '/'),
      ...args,
    ])
}

function normalizedCopiedSources(): string[] {
  return jest
    .mocked(cp)
    .mock.calls.map(([source]) => String(source).replace(/\\+/g, '/'))
}

function expectBundledDocsSnapshot() {
  const copies = jest
    .mocked(cp)
    .mock.calls.filter(([source]) =>
      String(source).replace(/\\/g, '/').endsWith('/docs')
    )
  expect(copies).toHaveLength(1)
  const [[, destination, options]] = copies
  expect(String(destination).replace(/\\/g, '/')).toBe(
    '/tmp/next-upgrade-test/docs'
  )
  expect(options).toEqual({ recursive: true })
}

function normalizedWriteFileCalls() {
  return normalizedFileWriteCalls().filter(([path]) =>
    String(path).includes('/skills/')
  )
}

function overrideTTY(
  target: NodeJS.ReadStream | NodeJS.WriteStream,
  value: boolean = true
): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, 'isTTY')
  restoreDescriptors.push(() => {
    if (descriptor) {
      Object.defineProperty(target, 'isTTY', descriptor)
    } else {
      delete target.isTTY
    }
  })
  Object.defineProperty(target, 'isTTY', {
    configurable: true,
    value,
  })
}

describe('agentic upgrade prompts', () => {
  const originalPath = process.env.PATH
  const originalUseCurrentCli = process.env.__NEXT_UPGRADE_USE_CURRENT_CLI
  const originalExpectedCliVersion =
    process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
  const originalScheduledHandoff = process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF
  const originalFetch = global.fetch
  const originalExitCode = process.exitCode

  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(readReleaseAgePolicy).mockResolvedValue(null)
    // Use the real lookup and validation unless a test overrides it.
    jest
      .mocked(resolveCanaryVersion)
      .mockImplementation(
        jest.requireActual('next/dist/lib/upgrade/resolve-canary-version')
          .resolveCanaryVersion
      )
    jest.mocked(Telemetry).mockImplementation(
      () =>
        ({
          record: jest.fn(),
          flush: jest.fn().mockResolvedValue([]),
        }) as never
    )
    jest.mocked(getHarnessModels).mockImplementation(async (name) =>
      (name === 'codex'
        ? [
            ['gpt-5.6-terra', 'GPT-5.6-Terra'],
            ['gpt-5.6-sol', 'GPT-5.6-Sol'],
            ['gpt-6-astra', 'GPT-6-Astra'],
          ]
        : [
            ['claude-sonnet-5[1m]', 'Claude Sonnet 5 (1M)'],
            ['opus', 'Claude Opus (latest)'],
            ['fable', 'Claude Fable (latest)'],
          ]
      ).map(([id, label]) => ({
        id,
        label,
        description: '',
        efforts:
          name === 'codex'
            ? ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
            : ['low', 'medium', 'high', 'max'],
        isDefault: false,
      }))
    )
    crossSpawn.sync.mockReturnValue({
      status: 0,
      stdout:
        '  --approve-for-me  Route approval requests through automatic review\n  --permission-mode <mode>  Permission mode to use for the session\n                                        (choices: "acceptEdits", "auto", "manual")',
    })
    process.env.__NEXT_UPGRADE_USE_CURRENT_CLI = '1'
    process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION = cliVersion
    delete process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF
    delete process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES
    global.fetch = jest.fn()
    process.exitCode = undefined

    jest.mocked(getProjectDir).mockReturnValue('/workspace/app')
    jest.mocked(findDir).mockReturnValue('/workspace/app/app')
    jest.mocked(createSpinner).mockReturnValue({
      stop: jest.fn(),
    } as never)
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '14.1.1',
      targetVersion: '16.3.5',
      references: [
        'https://api.github.com/advisories?affects=next',
        'https://registry.npmjs.org/next',
      ],
      futureDefaults: [],
    })
    jest.mocked(mkdtemp).mockResolvedValue('/tmp/next-upgrade-test')
    jest.mocked(cp).mockResolvedValue(undefined)
    jest.mocked(readFile).mockResolvedValue('Run <codemod-command>')
    jest.mocked(mkdir).mockResolvedValue(undefined)
    jest.mocked(rm).mockResolvedValue(undefined)
    jest.mocked(writeFile).mockResolvedValue(undefined)
    jest.mocked(getAgentName).mockResolvedValue('codex')
    jest.mocked(loadConfig).mockResolvedValue({
      default: { experimental: { agentUpgrade: false } },
    } as never)
    jest
      .mocked(normalizeConfig)
      .mockImplementation(async (_phase, config) => config)
  })

  afterEach(() => {
    if (originalPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = originalPath
    }

    if (originalUseCurrentCli === undefined) {
      delete process.env.__NEXT_UPGRADE_USE_CURRENT_CLI
    } else {
      process.env.__NEXT_UPGRADE_USE_CURRENT_CLI = originalUseCurrentCli
    }

    process.exitCode = originalExitCode
    global.fetch = originalFetch
    if (originalExpectedCliVersion === undefined) {
      delete process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
    } else {
      process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION =
        originalExpectedCliVersion
    }
    while (restoreDescriptors.length > 0) {
      restoreDescriptors.pop()?.()
    }

    if (originalScheduledHandoff === undefined) {
      delete process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF
    } else {
      process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF = originalScheduledHandoff
    }

    delete process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES
  })

  it('writes the ready scheduled handoff to a new result file', async () => {
    const handoffPath = resolve('/tmp/next-upgrade-handoff.json')
    const guides = resolve('/tmp/next-upgrade-guides')
    process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF = handoffPath
    process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES = guides
    mockNpxCommandDirs.length = 0

    await spawnNextUpgrade(
      '/workspace/app',
      { revision: 'latest', verbose: false, agent: 'latest' },
      null
    )

    const handoff = jest
      .mocked(writeFile)
      .mock.calls.find(([path]) => path === handoffPath)
    if (handoff === undefined) {
      throw new Error('The scheduled handoff was not written.')
    }

    expect(handoff[2]).toEqual({ flag: 'wx' })
    const result = JSON.parse(String(handoff[1]))
    expect(result).toEqual({
      status: 'ready',
      installedVersion: '14.1.1',
      targetVersion: '16.3.5',
      prompt: expect.stringContaining('leave the verified changes there'),
    })
    // The guides go where the workflow's agent user can read them.
    expect(result.prompt).toContain(
      JSON.stringify(join(guides, 'upgrade', 'shared.md'))
    )
    // The run crosses a major, so the guide names the codemod. Probing a
    // package manager can run repository code, so the scheduled guide uses
    // npx without asking which manager the app has.
    expect(mockNpxCommandDirs).toEqual([])
    expect(
      jest
        .mocked(writeFile)
        .mock.calls.some(([, contents]) =>
          String(contents).includes('npx --yes @next/codemod@')
        )
    ).toBe(true)
    expect(process.exitCode).toBeUndefined()
    expect(mkdtemp).toHaveBeenCalledTimes(0)
    expect(cliSelect).toHaveBeenCalledTimes(0)
    expect(process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF).toBeUndefined()
    expect(process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES).toBeUndefined()
  })

  it('does not load the app config for a scheduled handoff', async () => {
    process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF = resolve(
      '/tmp/next-upgrade-handoff.json'
    )
    process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES = resolve(
      '/tmp/next-upgrade-guides'
    )

    await spawnNextUpgrade(
      '/workspace/app',
      { revision: 'latest', verbose: false, agent: 'latest' },
      null
    )

    expect(process.exitCode).toBeUndefined()
    expect(loadConfig).toHaveBeenCalledTimes(0)
    expect(normalizeConfig).toHaveBeenCalledTimes(0)
  })

  it('blocks a scheduled target on a newer major than the CLI', async () => {
    const handoffPath = resolve('/tmp/next-upgrade-handoff.json')
    process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF = handoffPath
    process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES = resolve(
      '/tmp/next-upgrade-guides'
    )
    const nextMajor = Number(cliVersion.split('.')[0]) + 1
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '14.1.1',
      targetVersion: `${nextMajor}.0.0`,
      references: [],
      futureDefaults: [],
    })

    await spawnNextUpgrade(
      '/workspace/app',
      { revision: 'latest', verbose: false, agent: 'latest' },
      null
    )

    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile).toHaveBeenCalledWith(
      handoffPath,
      JSON.stringify({
        status: 'blocked',
        reason: `Next.js ${nextMajor}.0.0 needs the scheduled upgrade workflow from a Next.js ${nextMajor} release. Change next-version in the workflow file to a Next.js ${nextMajor} release.`,
      }),
      { flag: 'wx' }
    )
    expect(process.exitCode).toBeUndefined()
    expect(mkdir).toHaveBeenCalledTimes(0)
  })

  it.each([
    '__NEXT_AGENT_UPGRADE_CI_HANDOFF',
    '__NEXT_AGENT_UPGRADE_CI_GUIDES',
  ] as const)(
    'refuses the normal upgrade when %s is set without an agent policy',
    async (name) => {
      process.env[name] = resolve('/tmp/next-upgrade-handoff')

      await spawnNextUpgrade(
        '/workspace/app',
        { revision: 'latest', verbose: false, agent: '' },
        null
      )

      expect(Log.error).toHaveBeenCalledWith(
        'Could not prepare the upgrade:',
        'A scheduled upgrade requires --agent=security or --agent=latest.'
      )
      expect(process.exitCode).toBe(1)
      expect(getProjectDir).toHaveBeenCalledTimes(0)
      expect(loadConfig).toHaveBeenCalledTimes(0)
      expect(writeFile).toHaveBeenCalledTimes(0)
    }
  )

  it.each(['unaffected', 'blocked', 'unknown'] as const)(
    'writes the %s scheduled assessment without failing',
    async (status) => {
      const handoffPath = resolve('/tmp/next-upgrade-handoff.json')
      process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF = handoffPath
      process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES = resolve(
        '/tmp/next-upgrade-guides'
      )
      jest
        .mocked(prepareUpgrade)
        .mockResolvedValue({ status, reason: `The upgrade is ${status}.` })

      await spawnNextUpgrade(
        '/workspace/app',
        { revision: 'latest', verbose: false, agent: 'security' },
        null
      )

      // The workflow reads the assessment and decides whether an agent starts.
      expect(writeFile).toHaveBeenCalledTimes(1)
      expect(writeFile).toHaveBeenCalledWith(
        handoffPath,
        JSON.stringify({ status, reason: `The upgrade is ${status}.` }),
        { flag: 'wx' }
      )
      expect(process.exitCode).toBeUndefined()
      expect(Log.error).toHaveBeenCalledTimes(0)
      expect(mkdir).toHaveBeenCalledTimes(0)
      expect(cp).toHaveBeenCalledTimes(0)
      expect(cliSelect).toHaveBeenCalledTimes(0)
    }
  )

  it.each([
    ['without a guide directory', { guides: undefined }],
    ['with a relative handoff path', { handoff: 'next-upgrade-handoff.json' }],
    ['with a relative guide directory', { guides: 'next-upgrade-guides' }],
    ['without an exact CLI version', { expectedVersion: undefined }],
  ])(
    'refuses a scheduled handoff %s',
    async (
      _,
      overrides: {
        handoff?: string
        guides?: string | undefined
        expectedVersion?: string | undefined
      }
    ) => {
      const settings = {
        handoff: resolve('/tmp/next-upgrade-handoff.json'),
        guides: resolve('/tmp/next-upgrade-guides'),
        expectedVersion: cliVersion,
        ...overrides,
      }
      process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF = settings.handoff
      if (settings.guides === undefined) {
        delete process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES
      } else {
        process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES = settings.guides
      }

      if (settings.expectedVersion === undefined) {
        delete process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
      } else {
        process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION =
          settings.expectedVersion
      }

      await spawnNextUpgrade(
        '/workspace/app',
        { revision: 'latest', verbose: false, agent: 'latest' },
        null
      )

      expect(Log.error).toHaveBeenCalledWith(
        'Could not prepare the upgrade:',
        'A scheduled upgrade requires an exact CLI version and absolute handoff and guide paths.'
      )
      expect(process.exitCode).toBe(1)
      expect(prepareUpgrade).toHaveBeenCalledTimes(0)
      expect(writeFile).toHaveBeenCalledTimes(0)
      expect(mkdtemp).toHaveBeenCalledTimes(0)
      expect(global.fetch).toHaveBeenCalledTimes(0)
    }
  )

  it('refuses a scheduled handoff for the experimental-future policy', async () => {
    process.env.__NEXT_AGENT_UPGRADE_CI_HANDOFF = resolve(
      '/tmp/next-upgrade-handoff.json'
    )
    process.env.__NEXT_AGENT_UPGRADE_CI_GUIDES = resolve(
      '/tmp/next-upgrade-guides'
    )

    await spawnNextUpgrade(
      '/workspace/app',
      { revision: 'latest', verbose: false, agent: 'experimental-future' },
      null
    )

    expect(Log.error).toHaveBeenCalledWith(
      'Could not prepare the upgrade:',
      'Scheduled upgrades require the explicit security or latest policy.'
    )
    expect(process.exitCode).toBe(1)
    expect(prepareUpgrade).toHaveBeenCalledTimes(0)
    expect(writeFile).toHaveBeenCalledTimes(0)
  })

  it('uses the pinned CLI without looking up canary again', async () => {
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'unaffected',
      reason: 'Already current.',
    })

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'security',
      },
      null
    )

    expect(global.fetch).toHaveBeenCalledTimes(0)
    expect(crossSpawn).toHaveBeenCalledTimes(0)
    expect(prepareUpgrade).toHaveBeenCalledTimes(1)
    expect(process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION).toBeUndefined()
    expect(process.env.__NEXT_UPGRADE_USE_CURRENT_CLI).toBeUndefined()
  })

  it('rejects a worker running a different CLI version', async () => {
    process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION = '0.0.0'

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'security',
      },
      null
    )

    expect(Log.error).toHaveBeenCalledWith(
      'Could not prepare the upgrade:',
      `Expected Next.js 0.0.0 for the upgrade, but launched ${cliVersion}.`
    )
    expect(process.exitCode).toBe(1)
    expect(global.fetch).toHaveBeenCalledTimes(0)
    expect(prepareUpgrade).toHaveBeenCalledTimes(0)
  })

  it.each([undefined, '1'])(
    'reuses the current CLI when it is the resolved canary with legacy guard %s',
    async (legacyGuard) => {
      delete process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
      if (legacyGuard === undefined) {
        delete process.env.__NEXT_UPGRADE_USE_CURRENT_CLI
      } else {
        process.env.__NEXT_UPGRADE_USE_CURRENT_CLI = legacyGuard
      }
      // The CLI version is inlined at build time and is not a canary on
      // release builds, so resolve the canary to it directly instead of
      // through the registry check.
      jest.mocked(resolveCanaryVersion).mockResolvedValue(cliVersion)
      jest.mocked(prepareUpgrade).mockResolvedValue({
        status: 'unaffected',
        reason: 'Already current.',
      })

      await spawnNextUpgrade(
        '/workspace/app',
        {
          revision: 'latest',
          verbose: false,
          agent: 'security',
        },
        null
      )

      expect(resolveCanaryVersion).toHaveBeenCalledTimes(1)
      expect(resolveCanaryVersion).toHaveBeenCalledWith(
        expect.objectContaining({ directory: '/workspace/app' })
      )
      expect(crossSpawn).toHaveBeenCalledTimes(0)
      expect(prepareUpgrade).toHaveBeenCalledTimes(1)
    }
  )

  it.each([true, 'security', 'latest', 'experimental-future'])(
    'delegates %s to the exact canary and preserves its failure status',
    async (agent) => {
      delete process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
      const version = '99.0.0-canary.35'
      jest
        .mocked(global.fetch)
        .mockResolvedValue(new Response(JSON.stringify({ version })))
      crossSpawn.mockImplementation(() => {
        const child = new EventEmitter()
        process.nextTick(() => child.emit('close', 42, null))
        return child
      })

      await spawnNextUpgrade(
        '/workspace/app',
        {
          revision: 'latest',
          verbose: true,
          agent,
        },
        null
      )

      expect(global.fetch).toHaveBeenCalledTimes(1)
      expect(global.fetch).toHaveBeenCalledWith(
        'https://registry.npmjs.org/next/canary',
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          cache: 'no-store',
        })
      )
      expect(crossSpawn).toHaveBeenCalledTimes(1)
      expect(crossSpawn).toHaveBeenCalledWith(
        'npx',
        [
          `next@${version}`,
          'upgrade',
          '/workspace/app',
          agent === true ? '--agent' : `--agent=${agent}`,
          '--verbose',
        ],
        expect.objectContaining({
          cwd: '/workspace/app',
          stdio: 'inherit',
          env: expect.objectContaining({
            __NEXT_UPGRADE_EXPECTED_CLI_VERSION: version,
            __NEXT_UPGRADE_USE_CURRENT_CLI: '1',
          }),
        })
      )
      expect(process.exitCode).toBe(42)
      expect(prepareUpgrade).toHaveBeenCalledTimes(0)
    }
  )

  it('delegates to the age-eligible canary instead of the latest tag', async () => {
    delete process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
    const selected = '99.0.0-canary.9'
    const tag = '99.0.0-canary.13'
    jest.mocked(readReleaseAgePolicy).mockResolvedValue({
      packageManagerVersion: '12.9.1',
      publishedBefore: Date.parse('2026-10-14T00:00:00Z'),
      isExcluded: () => false,
    })
    jest.mocked(queryReleaseMetadata).mockResolvedValue(
      JSON.stringify({
        'dist-tags': { canary: tag },
        versions: [tag, selected],
        time: {
          [tag]: '2026-10-15T23:00:00Z',
          [selected]: '2026-10-13T00:00:00Z',
        },
      })
    )
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0))
      return child
    })

    await spawnNextUpgrade(
      '/workspace/app',
      { revision: 'latest', verbose: false, agent: 'latest' },
      null
    )

    expect(crossSpawn).toHaveBeenCalledTimes(1)
    expect(crossSpawn).toHaveBeenCalledWith(
      'npx',
      [`next@${selected}`, 'upgrade', '/workspace/app', '--agent=latest'],
      expect.objectContaining({
        env: expect.objectContaining({
          __NEXT_UPGRADE_EXPECTED_CLI_VERSION: selected,
        }),
      })
    )
    expect(global.fetch).not.toHaveBeenCalled()
    expect(prepareUpgrade).not.toHaveBeenCalled()
  })

  it.each([
    ['HTTP error', () => Promise.resolve(new Response('', { status: 503 }))],
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    [
      'timeout',
      () => Promise.reject(new DOMException('Timed out', 'TimeoutError')),
    ],
    ['invalid JSON', () => Promise.resolve(new Response('invalid'))],
    ['missing version', () => Promise.resolve(new Response('{}'))],
    [
      'invalid version',
      () => Promise.resolve(new Response('{"version":"canary"}')),
    ],
  ] as const)('stops before upgrading on %s', async (_name, response) => {
    delete process.env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION
    jest.mocked(global.fetch).mockImplementation(response)

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'security',
      },
      null
    )

    expect(Log.error).toHaveBeenCalledWith(
      'Could not prepare the upgrade:',
      'Could not fetch the latest Next.js canary from npm.'
    )
    expect(process.exitCode).toBe(1)
    expect(crossSpawn).toHaveBeenCalledTimes(0)
    expect(prepareUpgrade).toHaveBeenCalledTimes(0)
  })

  it('uses the planned multiple-agent question and choices', async () => {
    delete process.env.__NEXT_UPGRADE_USE_CURRENT_CLI
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest.mocked(cliSelect).mockRejectedValue(undefined)

    await handoffUpgrade('Prepared upgrade prompt.', '/workspace/app', null)

    const selectOptions = jest.mocked(cliSelect).mock.calls[0][0]
    expect({
      progress: jest.mocked(Log.info).mock.calls,
      prompt: jest.mocked(Log.bootstrap).mock.calls,
      menu: {
        values: Object.entries(selectOptions.values),
        defaultValue: selectOptions.defaultValue,
        selected: selectOptions.selected,
        unselected: selectOptions.unselected,
        indentation: selectOptions.indentation,
      },
    }).toMatchInlineSnapshot(`
     {
       "menu": {
         "defaultValue": 0,
         "indentation": 2,
         "selected": "❯",
         "unselected": " ",
         "values": [
           [
             "codex",
             "Continue with Codex",
           ],
           [
             "claude",
             "Continue with Claude Code",
           ],
           [
             "copy",
             "Copy prompt for another coding agent",
           ],
         ],
       },
       "progress": [
         [
           "Looking for coding agents...",
         ],
       ],
       "prompt": [
         [
           "",
         ],
         [
           "  Multiple coding agents detected. Which one would you like to use?",
         ],
         [
           "  Use ↑/↓ to choose, Enter to confirm, or Esc to cancel.
     ",
         ],
         [
           "  Upgrade cancelled.
     ",
         ],
       ],
     }
    `)
  })

  it('uses the planned single-agent question', async () => {
    delete process.env.__NEXT_UPGRADE_USE_CURRENT_CLI
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockImplementation(async (file) => {
      if (/[/\\]codex(?:\.(?:exe|cmd|bat|com))?$/i.test(String(file))) return
      throw Object.assign(new Error('not found'), { code: 'ENOENT' })
    })
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest.mocked(cliSelect).mockRejectedValue(undefined)

    await handoffUpgrade('Prepared upgrade prompt.', '/workspace/app', null)

    expect(Log.bootstrap).toHaveBeenCalledWith(
      '  Codex detected. Would you like to proceed?'
    )
  })

  it.each([
    [
      'codex',
      'gpt-5.6-terra',
      'ultra',
      ['--model', 'gpt-5.6-terra', '-c', 'model_reasoning_effort=ultra'],
    ],
    [
      'codex',
      'gpt-5.6-sol',
      'max',
      ['--model', 'gpt-5.6-sol', '-c', 'model_reasoning_effort=max'],
    ],
    [
      'codex',
      'gpt-6-astra',
      'high',
      ['--model', 'gpt-6-astra', '-c', 'model_reasoning_effort=high'],
    ],
    [
      'claude',
      'claude-sonnet-5[1m]',
      'high',
      ['--model', 'claude-sonnet-5[1m]', '--effort', 'high'],
    ],
    ['claude', 'opus', 'max', ['--model', 'opus', '--effort', 'max']],
    ['claude', 'fable', 'medium', ['--model', 'fable', '--effort', 'medium']],
  ])(
    'passes selected %s model %s and effort %s',
    async (agent, model, effort, flags) => {
      process.env.PATH = '/agents'
      overrideTTY(process.stdin)
      overrideTTY(process.stdout)
      jest.mocked(getAgentName).mockResolvedValue(null)
      jest.mocked(access).mockResolvedValue(undefined)
      jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
      jest
        .mocked(cliSelect)
        .mockResolvedValueOnce({ id: agent } as never)
        .mockResolvedValueOnce({ id: model } as never)
        .mockResolvedValueOnce({ id: effort } as never)
        .mockResolvedValueOnce({ id: 'yes' } as never)
        .mockResolvedValueOnce({ id: 'no' } as never)
      crossSpawn.mockImplementation(() => {
        const child = new EventEmitter()
        process.nextTick(() => {
          child.emit('spawn')
          child.emit('close', 0, null)
        })
        return child
      })

      const prompt = jest.fn((useWorktree: boolean | null) =>
        useWorktree ? 'Worktree prompt' : 'In-place prompt'
      )
      await handoffUpgrade(prompt, '/workspace/app', null)

      expect(prompt).toHaveBeenCalledWith(false)
      expect(crossSpawn).toHaveBeenCalledWith(
        expectedHarnessPath(agent),
        [
          ...flags,
          ...(agent === 'codex'
            ? [
                '-c',
                'sandbox_workspace_write.network_access=true',
                '--approve-for-me',
              ]
            : ['--permission-mode', 'auto']),
          'In-place prompt',
        ],
        { cwd: '/workspace/app', stdio: 'inherit' }
      )
      const modelMenu = jest.mocked(cliSelect).mock.calls[1][0]
      expect(modelMenu.values).toEqual(
        agent === 'codex'
          ? {
              'gpt-5.6-terra': 'GPT-5.6-Terra',
              'gpt-5.6-sol': 'GPT-5.6-Sol',
              'gpt-6-astra': 'GPT-6-Astra',
            }
          : {
              'claude-sonnet-5[1m]': 'Claude Sonnet 5 (1M)',
              opus: 'Claude Opus (latest)',
              fable: 'Claude Fable (latest)',
            }
      )
      const effortMenu = jest.mocked(cliSelect).mock.calls[2][0]
      expect(Object.keys(effortMenu.values)).toEqual(
        agent === 'claude'
          ? ['default', 'low', 'medium', 'high', 'max']
          : ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
      )
      expect(effortMenu.defaultValue).toBe(0)
      const permissionMenu = jest.mocked(cliSelect).mock.calls[3][0]
      expect(permissionMenu.values).toEqual({
        yes: 'Yes',
        no: 'No, ask for approval',
      })
      expect(permissionMenu.defaultValue).toBe(0)
      expect(jest.mocked(cliSelect).mock.calls[4][0].values).toEqual({
        yes: 'Yes',
        no: 'No',
      })
      const questions = jest
        .mocked(Log.bootstrap)
        .mock.calls.map(([value]) => String(value))
      expect(questions.filter((value) => value.startsWith('  ❯ '))).toEqual([
        `  ❯ Continue with ${agent === 'codex' ? 'Codex' : 'Claude Code'}`,
        `  ❯ ${modelMenu.values[model]}`,
        `  ❯ ${effort}`,
        '  ❯ Yes',
        '  ❯ No',
      ])
      expect(
        questions.findIndex((value) => value.includes('model should run'))
      ).toBeLessThan(
        questions.findIndex((value) => value.includes('reasoning effort'))
      )
      expect(
        questions.findIndex((value) => value.includes('reasoning effort'))
      ).toBeLessThan(
        questions.findIndex((value) => value.includes('permission mode'))
      )
    }
  )

  it('uses the selected model default when no effort override is chosen', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'codex' } as never)
      .mockResolvedValueOnce({ id: 'gpt-5.6-terra' } as never)
      .mockResolvedValueOnce({ id: 'default' } as never)
      .mockResolvedValueOnce({ id: 'yes' } as never)
      .mockResolvedValueOnce({ id: 'no' } as never)
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(Log.bootstrap).toHaveBeenCalledWith('  ❯ Model default')
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('codex'),
      [
        '--model',
        'gpt-5.6-terra',
        '-c',
        'sandbox_workspace_write.network_access=true',
        '--approve-for-me',
        'Upgrade prompt',
      ],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('uses discovered names, descriptions, defaults, and per-model efforts', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest.mocked(getHarnessModels).mockResolvedValue([
      {
        id: 'future-model',
        label: 'Future',
        description: 'For upgrades',
        efforts: ['high'],
        isDefault: false,
      },
      {
        id: 'recommended-model',
        label: 'Recommended',
        description: '',
        efforts: ['low'],
        isDefault: true,
      },
    ])
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'codex' })
      .mockResolvedValueOnce({ id: 'future-model' })
      .mockResolvedValueOnce({ id: 'high' })
      .mockResolvedValueOnce({ id: 'yes' })
      .mockResolvedValueOnce({ id: 'no' })
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })
    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)
    expect(jest.mocked(cliSelect).mock.calls[1][0]).toMatchObject({
      values: {
        'future-model': 'Future — For upgrades',
        'recommended-model': 'Recommended',
      },
      defaultValue: 1,
    })
    expect(jest.mocked(cliSelect).mock.calls[2][0].values).toEqual({
      default: 'Model default',
      high: 'high',
    })
    expect(getHarnessModels).toHaveBeenCalledWith(
      'codex',
      expectedHarnessPath('codex'),
      '/workspace/app',
      expect.any(AbortSignal)
    )
  })

  it.each(['codex', 'claude'])(
    'uses %s defaults without warnings when discovery is empty',
    async (agent) => {
      process.env.PATH = '/agents'
      overrideTTY(process.stdin)
      overrideTTY(process.stdout)
      jest.mocked(getAgentName).mockResolvedValue(null)
      jest.mocked(access).mockResolvedValue(undefined)
      jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
      jest.mocked(getHarnessModels).mockResolvedValue([])
      jest
        .mocked(cliSelect)
        .mockResolvedValueOnce({ id: agent })
        .mockResolvedValueOnce({ id: 'yes' })
        .mockRejectedValueOnce(undefined)
        .mockRejectedValueOnce(undefined)
        .mockResolvedValueOnce({ id: agent })
        .mockResolvedValueOnce({ id: 'yes' })
        .mockResolvedValueOnce({ id: 'no' })
      crossSpawn.mockImplementation(() => {
        const child = new EventEmitter()
        process.nextTick(() => child.emit('close', 0, null))
        return child
      })
      await handoffUpgrade('Upgrade prompt', '/workspace/app', null)
      expect(getHarnessModels).toHaveBeenCalledTimes(2)
      expect(Log.warn).not.toHaveBeenCalled()
      expect(Log.error).not.toHaveBeenCalled()
      expect(crossSpawn).toHaveBeenCalledWith(
        expectedHarnessPath(agent),
        [
          ...(agent === 'codex'
            ? [
                '-c',
                'sandbox_workspace_write.network_access=true',
                '--approve-for-me',
              ]
            : ['--permission-mode', 'auto']),
          'Upgrade prompt',
        ],
        { cwd: '/workspace/app', stdio: 'inherit' }
      )
    }
  )

  it('skips unavailable efforts and goes back directly to model selection', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest.mocked(getHarnessModels).mockResolvedValue([
      {
        id: 'default',
        label: 'Default',
        description: '',
        efforts: [],
        isDefault: true,
      },
    ])
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'claude' })
      .mockResolvedValueOnce({ id: 'default' })
      .mockRejectedValueOnce(undefined)
      .mockResolvedValueOnce({ id: 'default' })
      .mockResolvedValueOnce({ id: 'yes' })
      .mockResolvedValueOnce({ id: 'no' })
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })
    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)
    expect(jest.mocked(cliSelect).mock.calls[3][0].values).toEqual({
      default: 'Default',
    })
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('claude'),
      ['--model', 'default', '--permission-mode', 'auto', 'Upgrade prompt'],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
    expect(getHarnessModels).toHaveBeenCalledTimes(2)
  })

  it('prefetches both catalogs before agent selection and cancels unused discovery before launch', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    let resolveCodex!: (
      models: Awaited<ReturnType<typeof getHarnessModels>>
    ) => void
    const cancelled: string[] = []
    jest.mocked(getHarnessModels).mockImplementation(
      (name, _path, _cwd, signal) =>
        new Promise((resolve) => {
          if (name === 'codex') resolveCodex = resolve
          signal!.addEventListener(
            'abort',
            () => {
              cancelled.push(name)
              resolve(null)
            },
            { once: true }
          )
        })
    )
    jest
      .mocked(cliSelect)
      .mockImplementationOnce(async () => {
        expect(
          jest.mocked(getHarnessModels).mock.calls.map(([name]) => name)
        ).toEqual(['codex', 'claude'])
        resolveCodex([
          {
            id: 'fresh',
            label: 'Fresh',
            description: '',
            efforts: [],
            isDefault: true,
          },
        ])
        return { id: 'codex' }
      })
      .mockImplementationOnce(async () => {
        expect(cancelled).toEqual([])
        return { id: 'fresh' }
      })
      .mockResolvedValueOnce({ id: 'yes' })
      .mockResolvedValueOnce({ id: 'no' })
    crossSpawn.mockImplementation(() => {
      expect(cancelled).toContain('claude')
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })
    expect(await handoffUpgrade('Upgrade prompt', '/workspace/app', null)).toBe(
      'handed_off'
    )
  })

  it.each(['cancel', 'copy'])(
    'cleans up prefetched discovery when choosing %s',
    async (choice) => {
      process.env.PATH = '/agents'
      overrideTTY(process.stdin)
      overrideTTY(process.stdout)
      jest.mocked(getAgentName).mockResolvedValue(null)
      jest.mocked(access).mockResolvedValue(undefined)
      jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
      const cancelled: string[] = []
      jest.mocked(getHarnessModels).mockImplementation(
        (name, _path, _cwd, signal) =>
          new Promise((resolve) => {
            signal!.addEventListener(
              'abort',
              () => {
                cancelled.push(name)
                resolve(null)
              },
              { once: true }
            )
          })
      )
      if (choice === 'copy')
        jest.mocked(cliSelect).mockResolvedValueOnce({ id: 'copy' })
      else jest.mocked(cliSelect).mockRejectedValueOnce(undefined)
      await handoffUpgrade('Upgrade prompt', '/workspace/app', null)
      expect(cancelled).toEqual(['codex', 'claude'])
      expect(crossSpawn).not.toHaveBeenCalled()
    }
  )

  it('cancels when model discovery is interrupted', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest.mocked(getHarnessModels).mockResolvedValue(null)
    jest.mocked(cliSelect).mockResolvedValueOnce({ id: 'codex' })
    expect(await handoffUpgrade('Upgrade prompt', '/workspace/app', null)).toBe(
      'cancelled'
    )
    expect(cliSelect).toHaveBeenCalledTimes(1)
    expect(crossSpawn).not.toHaveBeenCalled()
  })

  it('preserves unexpected agent probe errors as the cause', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    const cause = Object.assign(new Error('too many open files'), {
      code: 'EMFILE',
    })
    jest.mocked(access).mockRejectedValue(cause)

    await expect(
      handoffUpgrade('Upgrade prompt', '/workspace/app', null)
    ).rejects.toMatchObject({ cause })
  })

  it.each([
    [
      'codex',
      'yes',
      ['-c', 'sandbox_workspace_write.network_access=true', '--approve-for-me'],
    ],
    [
      'codex',
      'no',
      [
        '-c',
        'sandbox_workspace_write.network_access=true',
        '--sandbox',
        'workspace-write',
        '--ask-for-approval',
        'on-request',
      ],
    ],
    ['claude', 'yes', ['--permission-mode', 'auto']],
    ['claude', 'no', ['--permission-mode', 'manual']],
  ])('passes %s %s permission flags', async (agent, useAuto, flags) => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: agent } as never)
      .mockResolvedValueOnce({
        id: agent === 'codex' ? 'gpt-5.6-terra' : 'opus',
      } as never)
      .mockResolvedValueOnce({ id: 'high' } as never)
      .mockResolvedValueOnce({ id: useAuto } as never)
      .mockResolvedValueOnce({ id: 'no' } as never)
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath(agent),
      [
        '--model',
        agent === 'codex' ? 'gpt-5.6-terra' : 'opus',
        ...(agent === 'codex'
          ? ['-c', 'model_reasoning_effort=high']
          : ['--effort', 'high']),
        ...flags,
        'Upgrade prompt',
      ],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('defaults to approval requests when the Codex CLI lacks Auto review', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    crossSpawn.sync.mockImplementation(() => {
      return { status: 0, stdout: '  --ask-for-approval <APPROVAL_POLICY>' }
    })
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'codex' } as never)
      .mockResolvedValueOnce({ id: 'gpt-5.6-terra' } as never)
      .mockResolvedValueOnce({ id: 'high' } as never)
      .mockResolvedValueOnce({ id: 'no' } as never)
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(crossSpawn.sync).toHaveBeenCalledWith(
      expectedHarnessPath('codex'),
      ['--help'],
      expect.objectContaining({ encoding: 'utf8' })
    )
    expect(jest.mocked(cliSelect).mock.calls[3][0].values).toEqual({
      yes: 'Yes',
      no: 'No',
    })
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('codex'),
      [
        '--model',
        'gpt-5.6-terra',
        '-c',
        'model_reasoning_effort=high',
        '-c',
        'sandbox_workspace_write.network_access=true',
        '--sandbox',
        'workspace-write',
        '--ask-for-approval',
        'on-request',
        'Upgrade prompt',
      ],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('uses explicit approval mode when the Claude CLI lacks Auto mode', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    crossSpawn.sync.mockReturnValue({
      status: 0,
      stdout:
        '  --permission-mode <mode>  Permission mode to use for the session\n                                        (choices: "default", "acceptEdits", "plan", "dontAsk", "bypassPermissions")',
    })
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'claude' } as never)
      .mockResolvedValueOnce({ id: 'opus' } as never)
      .mockResolvedValueOnce({ id: 'high' } as never)
      .mockResolvedValueOnce({ id: 'no' } as never)
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(crossSpawn.sync).toHaveBeenCalledWith(
      expectedHarnessPath('claude'),
      ['--help'],
      expect.objectContaining({ encoding: 'utf8' })
    )
    expect(jest.mocked(cliSelect).mock.calls[3][0].values).toEqual({
      yes: 'Yes',
      no: 'No',
    })
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('claude'),
      [
        '--model',
        'opus',
        '--effort',
        'high',
        '--permission-mode',
        'default',
        'Upgrade prompt',
      ],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('cancels the handoff when Ctrl+C is pressed at permission selection', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'codex' } as never)
      .mockResolvedValueOnce({ id: 'gpt-5.6-terra' } as never)
      .mockResolvedValueOnce({ id: 'high' } as never)
      .mockImplementationOnce(() => {
        process.stdin.emit('keypress', '\u0003', { name: 'c', ctrl: true })
        return Promise.reject(undefined)
      })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(process.exitCode).toBe(1)
    expect(crossSpawn).not.toHaveBeenCalled()
  })

  it('goes back through worktree, permission, effort, and model before launching', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'codex' })
      .mockResolvedValueOnce({ id: 'gpt-5.6-terra' })
      .mockResolvedValueOnce({ id: 'high' })
      .mockResolvedValueOnce({ id: 'yes' })
      .mockRejectedValueOnce(undefined)
      .mockResolvedValueOnce({ id: 'no' })
      .mockRejectedValueOnce(undefined)
      .mockRejectedValueOnce(undefined)
      .mockRejectedValueOnce(undefined)
      .mockResolvedValueOnce({ id: 'gpt-6-astra' })
      .mockResolvedValueOnce({ id: 'ultra' })
      .mockResolvedValueOnce({ id: 'yes' })
      .mockResolvedValueOnce({ id: 'no' })
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(jest.mocked(getHarnessModels).mock.calls).toHaveLength(2)
    expect(
      crossSpawn.sync.mock.calls.filter(([, args]) => args[0] === '--help')
    ).toHaveLength(1)
    expect(jest.mocked(cliSelect).mock.calls[7][0].defaultValue).toBe(1)
    expect(jest.mocked(cliSelect).mock.calls[9][0].defaultValue).toBe(0)
    expect(
      jest
        .mocked(Log.bootstrap)
        .mock.calls.map(([value]) => String(value))
        .filter((value) => value.startsWith('  ❯ '))
    ).toEqual([
      '  ❯ Continue with Codex',
      '  ❯ GPT-5.6-Terra',
      '  ❯ high',
      '  ❯ Yes',
      '  ❯ No, ask for approval',
      '  ❯ GPT-6-Astra',
      '  ❯ ultra',
      '  ❯ Yes',
      '  ❯ No',
    ])
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('codex'),
      [
        '--model',
        'gpt-6-astra',
        '-c',
        'model_reasoning_effort=ultra',
        '-c',
        'sandbox_workspace_write.network_access=true',
        '--approve-for-me',
        'Upgrade prompt',
      ],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('defaults to the selected model when the previous effort is unavailable', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'codex' })
      .mockResolvedValueOnce({ id: 'gpt-5.6-terra' })
      .mockResolvedValueOnce({ id: 'ultra' })
      .mockRejectedValueOnce(undefined)
      .mockRejectedValueOnce(undefined)
      .mockRejectedValueOnce(undefined)
      .mockResolvedValueOnce({ id: 'claude' })
      .mockResolvedValueOnce({ id: 'opus' })
      .mockResolvedValueOnce({ id: 'default' })
      .mockResolvedValueOnce({ id: 'yes' })
      .mockResolvedValueOnce({ id: 'no' })
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(jest.mocked(cliSelect).mock.calls[8][0].defaultValue).toBe(0)
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('claude'),
      ['--model', 'opus', '--permission-mode', 'auto', 'Upgrade prompt'],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('reuses Claude permission support after going back', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'claude' })
      .mockResolvedValueOnce({ id: 'opus' })
      .mockResolvedValueOnce({ id: 'high' })
      .mockRejectedValueOnce(undefined)
      .mockResolvedValueOnce({ id: 'medium' })
      .mockResolvedValueOnce({ id: 'yes' })
      .mockResolvedValueOnce({ id: 'no' })
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(
      crossSpawn.sync.mock.calls.filter(([, args]) => args[0] === '--help')
    ).toHaveLength(1)
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('claude'),
      [
        '--model',
        'opus',
        '--effort',
        'medium',
        '--permission-mode',
        'auto',
        'Upgrade prompt',
      ],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('returns from worktree to effort when Auto mode is unavailable', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    crossSpawn.sync.mockImplementation(() => {
      return { status: 0, stdout: '  --ask-for-approval <APPROVAL_POLICY>' }
    })
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'codex' })
      .mockResolvedValueOnce({ id: 'gpt-5.6-terra' })
      .mockResolvedValueOnce({ id: 'high' })
      .mockRejectedValueOnce(undefined)
      .mockResolvedValueOnce({ id: 'max' })
      .mockResolvedValueOnce({ id: 'no' })
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })

    await handoffUpgrade('Upgrade prompt', '/workspace/app', null)

    expect(
      crossSpawn.sync.mock.calls.filter(([, args]) => args[0] === '--help')
    ).toHaveLength(1)
    expect(jest.mocked(cliSelect).mock.calls[4][0].values).toEqual({
      default: 'Model default',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
      ultra: 'ultra',
    })
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('codex'),
      [
        '--model',
        'gpt-5.6-terra',
        '-c',
        'model_reasoning_effort=max',
        '-c',
        'sandbox_workspace_write.network_access=true',
        '--sandbox',
        'workspace-write',
        '--ask-for-approval',
        'on-request',
        'Upgrade prompt',
      ],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('uses the existing agent settings without prompting interactively', async () => {
    const prompt = jest.fn(() => 'Prepared upgrade prompt.')

    await handoffUpgrade(prompt, '/workspace/app', null)

    expect(prompt).toHaveBeenCalledWith(null)
    expect(Log.bootstrap).toHaveBeenCalledWith('Prepared upgrade prompt.')
    expect(cliSelect).toHaveBeenCalledTimes(0)
    expect(crossSpawn).toHaveBeenCalledTimes(0)
  })

  it('passes the accepted worktree choice to the prompt factory', async () => {
    process.env.PATH = '/agents'
    overrideTTY(process.stdin)
    overrideTTY(process.stdout)
    jest.mocked(getAgentName).mockResolvedValue(null)
    jest.mocked(access).mockResolvedValue(undefined)
    jest.mocked(stat).mockResolvedValue({ isFile: () => true } as never)
    crossSpawn.sync.mockImplementation(() => {
      return { status: 0, stdout: '  --approve-for-me' }
    })
    jest
      .mocked(cliSelect)
      .mockResolvedValueOnce({ id: 'codex' } as never)
      .mockResolvedValueOnce({ id: 'gpt-5.6-terra' } as never)
      .mockResolvedValueOnce({ id: 'high' } as never)
      .mockResolvedValueOnce({ id: 'yes' } as never)
      .mockResolvedValueOnce({ id: 'yes' } as never)
    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter()
      process.nextTick(() => child.emit('close', 0, null))
      return child
    })
    const prompt = jest.fn(() => 'Worktree prompt')

    await handoffUpgrade(prompt, '/workspace/app', null)

    expect(prompt).toHaveBeenCalledWith(true)
    expect(crossSpawn).toHaveBeenCalledWith(
      expectedHarnessPath('codex'),
      [
        '--model',
        'gpt-5.6-terra',
        '-c',
        'model_reasoning_effort=high',
        '-c',
        'sandbox_workspace_write.network_access=true',
        '--approve-for-me',
        'Worktree prompt',
      ],
      { cwd: '/workspace/app', stdio: 'inherit' }
    )
  })

  it('leaves the worktree choice open outside a TTY', async () => {
    overrideTTY(process.stdin, false)
    overrideTTY(process.stdout, false)
    jest.mocked(getAgentName).mockResolvedValue(null)
    const prompt = jest.fn((useWorktree: boolean | null) =>
      useWorktree === null ? 'Choice pending prompt' : 'Selected prompt'
    )

    await handoffUpgrade(prompt, '/workspace/app', null)

    expect(prompt).toHaveBeenCalledWith(null)
    expect(Log.bootstrap).toHaveBeenCalledWith(
      expect.stringContaining('Choice pending prompt')
    )
    expect(cliSelect).toHaveBeenCalledTimes(0)
    expect(crossSpawn).toHaveBeenCalledTimes(0)
  })

  it('passes the complete migration prompt to an existing agent', async () => {
    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'security',
      },
      null
    )

    expect(prepareUpgrade).toHaveBeenCalledWith(
      '/workspace/app',
      'security',
      expect.any(Object)
    )
    const [guidePath, guide] = jest.mocked(writeFile).mock.calls[0]
    expect(String(guidePath).replace(/\\+/g, '/')).toBe(
      '/tmp/next-upgrade-test/upgrade/different-major.md'
    )
    expect(String(guide)).toMatch(
      /^Run npx @next\/codemod@\S+ upgrade 16\.3\.5 --yes --skip-adoption$/
    )
    expectBundledDocsSnapshot()
    const copiedSources = normalizedCopiedSources()
    expect(copiedSources).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/lib/upgrade/shared.md'),
        expect.stringContaining('/lib/upgrade/different-major.md'),
      ])
    )
    expect(
      copiedSources.some((source) =>
        source.includes('/lib/upgrade/future-defaults.md')
      )
    ).toBe(false)
    expect(normalizedBootstrapCalls()).toMatchInlineSnapshot(`
     [
       [
         "Read and follow "/tmp/next-upgrade-test/upgrade/shared.md" first. Attempt its applicable duplicate checks before changing files. If a check is unavailable, report it and continue. Stop only if you find equivalent work. Then read and follow every applicable instruction in "/tmp/next-upgrade-test/upgrade/different-major.md".

     We're upgrading the app in "/workspace/app" from Next.js 14.1.1 to 16.3.5 because the installed version is affected by a published security advisory.

     Follow the user's worktree choice. If they do not specify, use a separate Git worktree when the app is in a Git repository. Run upgrade commands from this app's corresponding directory in that worktree. If the app is not in a Git repository, upgrade it in place.

     Set \`experimental.agentUpgrade\` to "security" in the app's Next.js config as part of this upgrade. Preserve unrelated configuration. If the target Next.js version does not support this option, skip the setting and report why.

     References:
     - https://api.github.com/advisories?affects=next
     - https://registry.npmjs.org/next

     When this task ends, report its result once. After completing the requested upgrade and all applicable verification, run \`npx next@<cli-version> internal report-agent-upgrade <run-id> success\`. If the attempted upgrade remains unsuccessful after repairs or verification fails, run \`npx next@<cli-version> internal report-agent-upgrade <run-id> failure\`. If you stop for duplicate work, user cancellation, or an unavailable prerequisite, do not report success or failure. Explain the result to the user separately; never include project details or error text in the telemetry command.",
       ],
     ]
    `)
  })

  it('renders verbose codemod instructions in the guide', async () => {
    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: true,
        agent: 'security',
      },
      null
    )

    const [guidePath, guide] = jest.mocked(writeFile).mock.calls[0]
    expect(String(guidePath).replace(/\\+/g, '/')).toBe(
      '/tmp/next-upgrade-test/upgrade/different-major.md'
    )
    expect(String(guide)).toMatch(/--skip-adoption --verbose$/)
  })

  it('defaults a bare agent upgrade to security', async () => {
    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: true,
      },
      null
    )

    expect(loadConfig).toHaveBeenCalledWith(
      PHASE_PRODUCTION_BUILD,
      '/workspace/app',
      { rawConfig: true }
    )
    expect(prepareUpgrade).toHaveBeenCalledWith(
      '/workspace/app',
      'security',
      expect.any(Object)
    )
  })

  it('defaults NODE_ENV to production and chdirs into an existing target directory while loading config', async () => {
    const existingDir = resolve(__dirname)
    const originalCwd = process.cwd()
    const originalNodeEnv = process.env.NODE_ENV
    jest.mocked(getProjectDir).mockReturnValue(existingDir)

    let observedCwd: string | undefined
    let observedNodeEnv: string | undefined
    jest.mocked(loadConfig).mockImplementation(async () => {
      observedCwd = process.cwd()
      observedNodeEnv = process.env.NODE_ENV
      return { default: {} } as never
    })

    delete (process.env as Record<string, string | undefined>).NODE_ENV
    try {
      await spawnNextUpgrade(
        existingDir,
        { revision: 'latest', verbose: false, agent: 'latest' },
        null
      )
      expect('NODE_ENV' in process.env).toBe(false)
    } finally {
      ;(process.env as Record<string, string | undefined>).NODE_ENV =
        originalNodeEnv
    }

    expect(observedCwd).toBe(existingDir)
    expect(observedNodeEnv).toBe('production')
    expect(process.cwd()).toBe(originalCwd)
    expect(prepareUpgrade).toHaveBeenCalledWith(
      existingDir,
      'latest',
      expect.any(Object)
    )
  })

  it('warns and continues with defaults when next.config throws during upgrade preparation', async () => {
    jest
      .mocked(loadConfig)
      .mockRejectedValue(new Error('Please set NEXTAUTH_SECRET'))

    await spawnNextUpgrade(
      '/workspace/app',
      { revision: 'latest', verbose: false, agent: 'latest' },
      null
    )

    expect(Log.warn).toHaveBeenCalledWith(
      'Could not load Next.js config during upgrade preparation; continuing with default settings:',
      'Please set NEXTAUTH_SECRET'
    )
    expect(process.exitCode).toBeUndefined()
    expect(prepareUpgrade).toHaveBeenCalledWith(
      '/workspace/app',
      'latest',
      undefined
    )
  })

  it.each(['security', 'latest', 'experimental-future'] as const)(
    'uses the configured %s policy for a bare agent upgrade',
    async (policy) => {
      jest.mocked(loadConfig).mockResolvedValue({
        default: { experimental: { agentUpgrade: policy } },
      } as never)

      await spawnNextUpgrade(
        '/workspace/app',
        {
          revision: 'latest',
          verbose: false,
          agent: true,
        },
        null
      )

      expect(prepareUpgrade).toHaveBeenCalledWith('/workspace/app', policy, {
        experimental: { agentUpgrade: policy },
      })
      expect(Log.bootstrap).toHaveBeenCalledWith(
        expect.stringContaining(
          `Set \`experimental.agentUpgrade\` to "${policy}"`
        )
      )
    }
  )

  it('passes the latest target to the existing agent', async () => {
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '16.2.12',
      targetVersion: '16.3.5',
      references: ['https://registry.npmjs.org/next/latest'],
      futureDefaults: [],
    })

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'latest',
      },
      null
    )

    expect(loadConfig).toHaveBeenCalledTimes(1)
    expect(prepareUpgrade).toHaveBeenCalledWith(
      '/workspace/app',
      'latest',
      expect.any(Object)
    )
    expect(readFile).toHaveBeenCalledTimes(0)
    expect(writeFile).toHaveBeenCalledTimes(0)
    expect(
      normalizedCopiedSources().some((source) =>
        source.includes('/lib/upgrade/future-defaults.md')
      )
    ).toBe(false)
    expect(
      normalizedCopiedSources().some((source) =>
        source.includes('/docs/pages/')
      )
    ).toBe(false)
    expect(normalizedBootstrapCalls()).toMatchInlineSnapshot(`
     [
       [
         "Read and follow "/tmp/next-upgrade-test/upgrade/shared.md" first. Attempt its applicable duplicate checks before changing files. If a check is unavailable, report it and continue. Stop only if you find equivalent work. Then read and follow every applicable instruction in "/tmp/next-upgrade-test/upgrade/same-major.md".

     We're upgrading the app in "/workspace/app" from Next.js 16.2.12 to 16.3.5 because a newer stable Next.js release is available.

     Follow the user's worktree choice. If they do not specify, use a separate Git worktree when the app is in a Git repository. Run upgrade commands from this app's corresponding directory in that worktree. If the app is not in a Git repository, upgrade it in place.

     Set \`experimental.agentUpgrade\` to "latest" in the app's Next.js config as part of this upgrade. Preserve unrelated configuration. If the target Next.js version does not support this option, skip the setting and report why.

     References:
     - https://registry.npmjs.org/next/latest

     When this task ends, report its result once. After completing the requested upgrade and all applicable verification, run \`npx next@<cli-version> internal report-agent-upgrade <run-id> success\`. If the attempted upgrade remains unsuccessful after repairs or verification fails, run \`npx next@<cli-version> internal report-agent-upgrade <run-id> failure\`. If you stop for duplicate work, user cancellation, or an unavailable prerequisite, do not report success or failure. Explain the result to the user separately; never include project details or error text in the telemetry command.",
       ],
     ]
    `)
  })

  it('uses the same-major guide for a security update', async () => {
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '15.0.0',
      targetVersion: '15.5.26',
      references: ['https://example.com/advisory'],
      futureDefaults: [],
    })

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'security',
      },
      null
    )

    expect(normalizedBootstrapCalls().flat().join('\n')).toContain(
      '/upgrade/shared.md'
    )
    expect(normalizedBootstrapCalls().flat().join('\n')).toContain(
      '/upgrade/same-major.md'
    )
    expect(readFile).toHaveBeenCalledTimes(0)
    expect(writeFile).toHaveBeenCalledTimes(0)
    expect(normalizedCopiedSources()).toEqual([
      expect.stringContaining('/lib/upgrade/shared.md'),
      expect.stringContaining('/lib/upgrade/same-major.md'),
    ])
  })

  it('uses the different-major guide for a latest update', async () => {
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '15.5.26',
      targetVersion: '16.3.5',
      references: ['https://registry.npmjs.org/next/latest'],
      futureDefaults: [],
    })

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'latest',
      },
      null
    )

    expect(normalizedBootstrapCalls().flat().join('\n')).toContain(
      '/upgrade/different-major.md'
    )
    expect(
      normalizedCopiedSources().some((source) =>
        source.includes('/lib/upgrade/future-defaults.md')
      )
    ).toBe(false)
  })

  it('adds the Future Defaults guide after a different-major update', async () => {
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '15.5.26',
      targetVersion: '16.3.5',
      references: ['https://registry.npmjs.org/next/latest'],
      futureDefaults: [],
    })

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'experimental-future',
      },
      null
    )

    const prompt = normalizedBootstrapCalls().flat().join('\n')
    expect(prompt).toContain('/upgrade/different-major.md')
    expect(prompt).toContain('/upgrade/future-defaults.md')
    expect(normalizedCopiedSources()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/lib/upgrade/future-defaults.md'),
      ])
    )
  })

  it.each(['latest', 'experimental-future'] as const)(
    'hands off the exact canary target for %s upgrades',
    async (policy) => {
      jest.mocked(prepareUpgrade).mockResolvedValue({
        status: 'ready',
        installedVersion: '17.2.0-canary.4',
        targetVersion: '17.2.0-canary.9',
        references: ['https://registry.npmjs.org/next/canary'],
        futureDefaults: [],
      })

      await spawnNextUpgrade(
        '/workspace/app',
        {
          revision: 'latest',
          verbose: false,
          agent: policy,
        },
        null
      )

      expect(prepareUpgrade).toHaveBeenCalledWith(
        '/workspace/app',
        policy,
        expect.any(Object)
      )
      const prompt = normalizedBootstrapCalls().flat().join('\n')
      expect(prompt).toContain(
        'from Next.js 17.2.0-canary.4 to 17.2.0-canary.9'
      )
      expect(prompt).toContain(
        policy === 'latest'
          ? 'newer canary Next.js release'
          : 'latest canary release'
      )
      expect(prompt).toContain('https://registry.npmjs.org/next/canary')
      expect(readFile).toHaveBeenCalledTimes(0)
      expect(writeFile).toHaveBeenCalledTimes(0)
    }
  )

  it('names the stable target in a prerelease latest upgrade handoff', async () => {
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '17.2.0-rc.1',
      targetVersion: '17.2.0',
      references: ['https://registry.npmjs.org/next/latest'],
      futureDefaults: [],
    })

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'latest',
      },
      null
    )

    const prompt = normalizedBootstrapCalls().flat().join('\n')
    expect(prompt).toContain('from Next.js 17.2.0-rc.1 to 17.2.0')
    expect(prompt).toContain('newer stable Next.js release')
    expect(prompt).toContain('https://registry.npmjs.org/next/latest')
  })

  it.each([
    { cacheComponents: false, offline: true, installedVersion: '16.5.0' },
    { cacheComponents: true, offline: true, installedVersion: '16.5.0' },
    { cacheComponents: false, offline: false, installedVersion: '15.5.0' },
  ])(
    'hands off one reviewable Pages migration from $installedVersion (cacheComponents: $cacheComponents, offline: $offline)',
    async ({ cacheComponents, offline, installedVersion }) => {
      jest
        .mocked(loadConfig)
        .mockResolvedValue({ default: { cacheComponents } } as never)
      const pagesRouter = {
        pages: [
          { route: '/recital', file: 'pages/recital.tsx' },
          { route: '/café hall', file: 'pages/café hall.tsx' },
          { route: '/show/[id]', file: 'pages/show/[id].tsx' },
        ],
        appPages: [],
        appHandlers: [],
        basePath: '/music',
        api: [],
        special: [],
        cacheComponents,
        distDir: '.next',
        i18n: {
          defaultLocale: 'en',
          locales: ['en', 'it'],
          domainRouting: false,
          localeDetection: true,
        },
      }
      jest.mocked(prepareUpgrade).mockResolvedValue({
        status: 'ready',
        installedVersion,
        targetVersion: '16.5.0',
        references: [],
        pagesRouter,
        futureDefaults: [
          {
            name: 'Cache Components',
            availableSince: '16.3.0',
            isAdopted: () => false,
            isApplicable: () => true,
            adoptionDoc: [
              'docs/app/guides/migrating-to-cache-components.md',
              'skills/next-cache-components-adoption/SKILL.md',
            ],
            optimizationDoc: [
              'skills/next-cache-components-optimizer/SKILL.md',
            ],
          },
        ],
      })
      // A failed remote skill download must not remove the local workflow.
      crossSpawn.mockImplementation(() => {
        if (offline) throw new Error('offline')
        const child = Object.assign(new EventEmitter(), {
          stdout: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
          stderr: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
        })
        process.nextTick(() => {
          child.stdout.emit('data', 'Choose a strategy before adopting.\n')
          child.emit('close', 0)
        })
        return child
      })
      await spawnNextUpgrade(
        '/workspace/app',
        { revision: 'latest', verbose: false, agent: 'experimental-future' },
        null
      )
      expectBundledDocsSnapshot()
      expect(normalizedCopiedSources()).toEqual(
        expect.arrayContaining([
          expect.stringContaining('/lib/upgrade/pages-router.md'),
          expect.stringContaining('/lib/upgrade/check-pages-router.js'),
          expect.stringContaining('/lib/upgrade/replay-pages-router.js'),
        ])
      )
      const files = Object.fromEntries(
        normalizedFileWriteCalls().map(([file, data]) => [
          String(file),
          String(data),
        ])
      )
      expect(
        JSON.parse(files['/tmp/next-upgrade-test/upgrade/routes.json'])
      ).toEqual(pagesRouter)
      expect(
        JSON.parse(files['/tmp/next-upgrade-test/upgrade/requests.json'])
      ).toEqual({
        paths: {
          '/recital': ['/recital'],
          '/show/[id]': [],
          '/café hall': ['/caf%C3%A9%20hall'],
        },
        browser: [],
        exceptions: {},
        sameRouter: [],
      })
      expect(
        JSON.parse(files['/tmp/next-upgrade-test/upgrade/progress.json'])
      ).toEqual({
        '/café hall': { outcome: 'pending', evidence: '', buildId: '' },
        '/show/[id]': { outcome: 'pending', evidence: '', buildId: '' },
        '/recital': {
          outcome: 'pending',
          evidence: '',
          buildId: '',
        },
      })
      const prompt = normalizedBootstrapCalls().flat().join(' ')
      expect(prompt).toMatch(
        /pages-router\.md[\s\S]*check-pages-router\.cjs[\s\S]*migrating-to-cache-components\.md/
      )
      expect(prompt).toContain(
        cacheComponents
          ? 'Cache Components is already enabled'
          : 'Cache Components is not enabled'
      )
      expect(prompt).toContain('--baseline PORT')
      expect(prompt).toContain('--verify PORT')
      expect(prompt).not.toContain('/recital')
      expect(prompt).toContain('confirm scope')
      expect(prompt).toContain('one reviewable change')
      expect(prompt).toContain('sameRouter')
      expect(prompt).toContain('exceptions')
      expect(prompt).toContain('all UI routes in one candidate')
      expect(prompt).toContain('frameworkChanges')
      expect(prompt).toContain('defaultLocaleSlashRedirects')
      expect(prompt).toContain('redirectHeaders')
      expect(prompt).toContain('fallbackCacheHeaders')
      expect(prompt).toContain('pagesVerified')
      expect(prompt).toContain('previewCacheOnly')
      expect(prompt).toContain('fullMigration')
      expect(prompt).toContain('after capturing the original baseline')
      expect(prompt).toContain('leave the group on Pages')
      expect(prompt).toContain('continue with independent groups')
      expect(prompt).toContain('move the existing code')
      expect(prompt).toContain('App Router with cacheComponents: true')
      expect(prompt).toContain('Direct repair and verification')
      expect(prompt).toContain('Review the diff')
      expect(prompt).toContain('blockers, not success')
      expect(prompt).not.toContain('do not stop until')
      if (!offline) {
        expect(prompt).toMatch(
          /version update[\s\S]*pages-router\.md[\s\S]*Direct[\s\S]*next-cache-components-adoption\/PROMPT\.md/
        )
      }
    }
  )

  it('adds the Future Defaults guide after a same-major update', async () => {
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '16.2.0',
      targetVersion: '16.4.0',
      references: ['https://registry.npmjs.org/next/latest'],
      futureDefaults: [
        {
          name: 'Cache Components',
          availableSince: '16.3.0',
          isAdopted: jest.fn(() => false),
          adoptionDoc: [
            'docs/app/guides/migrating-to-cache-components.md',
            'skills/next-cache-components-adoption/SKILL.md',
          ],
          optimizationDoc: ['skills/next-cache-components-optimizer/SKILL.md'],
          isApplicable: jest.fn(() => true),
        },
      ],
    })

    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter & { setEncoding: jest.Mock }
        stderr: EventEmitter & { setEncoding: jest.Mock }
      }
      child.stdout = Object.assign(new EventEmitter(), {
        setEncoding: jest.fn(),
      })
      child.stderr = Object.assign(new EventEmitter(), {
        setEncoding: jest.fn(),
      })
      process.nextTick(() => {
        child.stdout.emit('data', 'Adopt Cache Components safely.\n')
        child.emit('close', 0)
      })
      return child
    })

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'experimental-future',
      },
      null
    )

    expectBundledDocsSnapshot()
    expect(crossSpawn).toHaveBeenCalledTimes(1)
    expect(readFile).toHaveBeenCalledTimes(0)
    expect(normalizedFileWriteCalls()).toEqual(normalizedWriteFileCalls())
    expect(normalizedCopiedSources()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/lib/upgrade/future-defaults.md'),
      ])
    )

    expect({
      prompt: normalizedBootstrapCalls(),
      savedInstructions: normalizedWriteFileCalls(),
    }).toMatchInlineSnapshot(`
     {
       "prompt": [
         [
           "Read and follow "/tmp/next-upgrade-test/upgrade/shared.md" first. Attempt its applicable duplicate checks before changing files. If a check is unavailable, report it and continue. Stop only if you find equivalent work. Then read and follow every applicable instruction in "/tmp/next-upgrade-test/upgrade/same-major.md".

     We're upgrading the app in "/workspace/app" from Next.js 16.2.0 to 16.4.0 because the Future policy applies the latest stable release and adopts its Future Defaults.

     Follow the user's worktree choice. If they do not specify, use a separate Git worktree when the app is in a Git repository. Run upgrade commands from this app's corresponding directory in that worktree. If the app is not in a Git repository, upgrade it in place.

     Set \`experimental.agentUpgrade\` to "experimental-future" in the app's Next.js config as part of this upgrade. Preserve unrelated configuration. If the target Next.js version does not support this option, skip the setting and report why.

     After completing and verifying the version update, read and follow "/tmp/next-upgrade-test/upgrade/future-defaults.md".
     Cache Components is not enabled. Using the App Router does not enable it.
     Adopt these Future Defaults in order:
     - Cache Components
       - Read and follow "/tmp/next-upgrade-test/docs/app/guides/migrating-to-cache-components.md".
       - Read and follow "/tmp/next-upgrade-test/skills/next-cache-components-adoption/PROMPT.md".
     Complete each adoption. Temporary opt-outs and TODO markers are intermediate work only; do not stop until they are removed and the adoption is fully verified.

     References:
     - https://registry.npmjs.org/next/latest

     When this task ends, report its result once. After completing the requested upgrade and all applicable verification, run \`npx next@<cli-version> internal report-agent-upgrade <run-id> success\`. If the attempted upgrade remains unsuccessful after repairs or verification fails, run \`npx next@<cli-version> internal report-agent-upgrade <run-id> failure\`. If you stop for duplicate work, user cancellation, or an unavailable prerequisite, do not report success or failure. Explain the result to the user separately; never include project details or error text in the telemetry command.",
         ],
       ],
       "savedInstructions": [
         [
           "/tmp/next-upgrade-test/skills/next-cache-components-adoption/PROMPT.md",
           "Adopt Cache Components safely.
     ",
         ],
       ],
     }
    `)
  })

  it('uses only the Future Defaults guide when the version is unchanged', async () => {
    jest.mocked(prepareUpgrade).mockResolvedValue({
      status: 'ready',
      installedVersion: '16.4.0',
      targetVersion: '16.4.0',
      references: ['https://registry.npmjs.org/next/latest'],
      futureDefaults: [
        {
          name: 'Cache Components',
          availableSince: '16.3.0',
          isAdopted: jest.fn(() => false),
          adoptionDoc: [
            'docs/app/guides/migrating-to-cache-components.md',
            'skills/next-cache-components-adoption/SKILL.md',
          ],
          optimizationDoc: ['skills/next-cache-components-optimizer/SKILL.md'],
          isApplicable: jest.fn(() => true),
        },
      ],
    })

    crossSpawn.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter & { setEncoding: jest.Mock }
        stderr: EventEmitter & { setEncoding: jest.Mock }
      }
      child.stdout = Object.assign(new EventEmitter(), {
        setEncoding: jest.fn(),
      })
      child.stderr = Object.assign(new EventEmitter(), {
        setEncoding: jest.fn(),
      })
      process.nextTick(() => {
        child.stdout.emit('data', 'Adopt Cache Components safely.\n')
        child.emit('close', 0)
      })
      return child
    })

    await spawnNextUpgrade(
      '/workspace/app',
      {
        revision: 'latest',
        verbose: false,
        agent: 'experimental-future',
      },
      null
    )

    expect(
      jest
        .mocked(cp)
        .mock.calls.map(([source, destination]) =>
          [String(source), String(destination)].map((path) =>
            path.replace(/\\+/g, '/')
          )
        )
    ).toEqual(
      expect.arrayContaining([
        [
          expect.stringContaining('/lib/upgrade/future-defaults.md'),
          '/tmp/next-upgrade-test/upgrade/future-defaults.md',
        ],
      ])
    )
    expect(readFile).not.toHaveBeenCalled()
    expect(normalizedFileWriteCalls()).not.toContainEqual([
      '/tmp/next-upgrade-test/upgrade/future-defaults.md',
      expect.anything(),
    ])
    expect(normalizedBootstrapCalls()).toMatchInlineSnapshot(`
     [
       [
         "Read and follow "/tmp/next-upgrade-test/upgrade/shared.md" first. Attempt its applicable duplicate checks before changing files. If a check is unavailable, report it and continue. Stop only if you find equivalent work. Then read and follow every applicable instruction in "/tmp/next-upgrade-test/upgrade/future-defaults.md".

     We're adopting the Future Defaults available to the app in "/workspace/app", which already uses Next.js 16.4.0.

     Follow the user's worktree choice. If they do not specify, use a separate Git worktree when the app is in a Git repository. Run upgrade commands from this app's corresponding directory in that worktree. If the app is not in a Git repository, upgrade it in place.

     Set \`experimental.agentUpgrade\` to "experimental-future" in the app's Next.js config as part of this upgrade. Preserve unrelated configuration. If the target Next.js version does not support this option, skip the setting and report why.

     Cache Components is not enabled. Using the App Router does not enable it.
     Adopt these Future Defaults in order:
     - Cache Components
       - Read and follow "/tmp/next-upgrade-test/docs/app/guides/migrating-to-cache-components.md".
       - Read and follow "/tmp/next-upgrade-test/skills/next-cache-components-adoption/PROMPT.md".
     Complete each adoption. Temporary opt-outs and TODO markers are intermediate work only; do not stop until they are removed and the adoption is fully verified.

     References:
     - https://registry.npmjs.org/next/latest

     When this task ends, report its result once. After completing the requested upgrade and all applicable verification, run \`npx next@<cli-version> internal report-agent-upgrade <run-id> success\`. If the attempted upgrade remains unsuccessful after repairs or verification fails, run \`npx next@<cli-version> internal report-agent-upgrade <run-id> failure\`. If you stop for duplicate work, user cancellation, or an unavailable prerequisite, do not report success or failure. Explain the result to the user separately; never include project details or error text in the telemetry command.",
       ],
     ]
    `)
  })
})

describe('upgrade model discovery protocol', () => {
  const discover: typeof getHarnessModels = jest.requireActual(
    'next/dist/lib/upgrade/model-discovery'
  ).getHarnessModels

  function probe(
    onRequest: (message: any, respond: (value: unknown) => void) => void
  ) {
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        write: jest.fn((line: string) => {
          onRequest(JSON.parse(line), (value) => {
            const json = JSON.stringify(value) + '\n'
            // Exercise both split frames and multiple frames in one chunk.
            child.stdout.emit('data', json.slice(0, 5))
            child.stdout.emit('data', json.slice(5))
          })
        }),
        end: jest.fn(),
      }),
      stdout: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
      stderr: new EventEmitter(),
      kill: jest.fn((_signal: string) => {
        process.nextTick(() => child.emit('close', null, 'SIGTERM'))
        return true
      }),
    })
    crossSpawn.mockImplementation(() => {
      process.nextTick(() => child.emit('spawn'))
      return child
    })
    return child
  }

  beforeEach(() => jest.resetAllMocks())
  afterEach(() => jest.useRealTimers())

  it('initializes Codex and follows pagination using opaque model IDs and advertised efforts', async () => {
    const requests: any[] = []
    const child = probe((message, respond) => {
      requests.push(message)
      if (message.method === 'initialize') {
        respond({ method: 'unrelated/notification', params: {} })
        respond({ id: message.id, result: {} })
      } else if (message.method === 'model/list') {
        respond({
          id: message.id,
          result: message.params.cursor
            ? {
                data: [
                  {
                    model: 'new-model',
                    displayName: 'New model',
                    description: 'Useful',
                    isDefault: true,
                    supportedReasoningEfforts: [
                      { reasoningEffort: 'future-effort' },
                    ],
                  },
                ],
                nextCursor: null,
              }
            : {
                data: [
                  { model: 'hidden', hidden: true },
                  {
                    model: 'first',
                    supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
                  },
                ],
                nextCursor: 'page-2',
              },
        })
      }
    })
    expect(await discover('codex', '/agents/codex', '/project')).toEqual([
      {
        id: 'first',
        label: 'first',
        description: '',
        efforts: ['low'],
        isDefault: false,
      },
      {
        id: 'new-model',
        label: 'New model',
        description: 'Useful',
        efforts: ['future-effort'],
        isDefault: true,
      },
    ])
    expect(requests.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'model/list',
      'model/list',
    ])
    expect(requests[3].params).toEqual({
      includeHidden: false,
      cursor: 'page-2',
    })
    expect(crossSpawn).toHaveBeenCalledWith('/agents/codex', ['app-server'], {
      cwd: '/project',
      env: expect.anything(),
      stdio: 'pipe',
    })
    // Without an environment the CLI inherits this one. Compared by identity,
    // so a failure never prints the environment.
    expect(crossSpawn.mock.calls[0][2].env === process.env).toBe(true)
    expect(child.stdin.end).toHaveBeenCalled()
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('reads Claude aliases, descriptions, default choice, and effort capabilities', async () => {
    const child = probe((message, respond) => {
      expect(message.type).toBe('control_request')
      expect(message.request).toEqual({ subtype: 'initialize' })
      respond({ type: 'system', subtype: 'init' })
      respond({
        type: 'control_response',
        response: { request_id: 'unrelated', subtype: 'error' },
      })
      respond({
        type: 'control_response',
        response: {
          request_id: message.request_id,
          subtype: 'success',
          response: {
            models: [
              {
                value: 'default',
                resolvedModel: 'concrete-model',
                displayName: 'Recommended',
                description: 'Latest',
                supportedEffortLevels: ['low', 'high'],
              },
              {
                value: 'haiku',
                supportsEffort: false,
                supportedEffortLevels: ['high'],
              },
              { value: 'older' },
            ],
          },
        },
      })
    })
    expect(await discover('claude', '/agents/claude', '/project')).toEqual([
      {
        id: 'default',
        label: 'Recommended',
        description: 'Latest',
        efforts: ['low', 'high'],
        isDefault: true,
      },
      {
        id: 'haiku',
        label: 'haiku',
        description: '',
        efforts: [],
        isDefault: false,
      },
      {
        id: 'older',
        label: 'older',
        description: '',
        efforts: [],
        isDefault: false,
      },
    ])
    expect(crossSpawn).toHaveBeenCalledWith(
      '/agents/claude',
      [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
      ],
      {
        cwd: '/project',
        env: expect.anything(),
        stdio: 'pipe',
      }
    )
    expect(crossSpawn.mock.calls[0][2].env === process.env).toBe(true)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('starts the CLI with the given environment', async () => {
    probe((message, respond) => {
      if (message.method === 'initialize') {
        respond({ id: message.id, result: {} })
      } else if (message.method === 'model/list') {
        respond({ id: message.id, result: { data: [], nextCursor: null } })
      }
    })
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      HOME: '/fresh',
      CODEX_HOME: '/fresh/codex',
    }
    await discover('codex', '/agents/codex', '/project', undefined, env)
    expect(crossSpawn).toHaveBeenCalledWith(
      '/agents/codex',
      ['app-server'],
      expect.objectContaining({ env })
    )
  })

  it.each(['codex', 'claude'] as const)(
    'returns no models for an empty %s catalog',
    async (name) => {
      probe((message, respond) => {
        if (message.method === 'initialize')
          respond({ id: message.id, result: {} })
        if (message.method === 'model/list')
          respond({ id: message.id, result: { data: [] } })
        if (message.type === 'control_request')
          respond({
            type: 'control_response',
            response: {
              request_id: message.request_id,
              subtype: 'success',
              response: { models: [] },
            },
          })
      })
      expect(await discover(name, '/agent', '/project')).toEqual([])
    }
  )

  it.each([
    'malformed JSON',
    'unexpected format',
    'protocol error',
    'repeated cursor',
  ])('handles %s and cleans up', async (failure) => {
    const child = probe((message, respond) => {
      if (message.method === 'initialize') {
        if (failure === 'malformed JSON') child.stdout.emit('data', '{\n')
        else respond({ id: message.id, result: {} })
      } else if (message.method === 'model/list') {
        respond(
          failure === 'protocol error'
            ? { id: message.id, error: { code: -1 } }
            : {
                id: message.id,
                result:
                  failure === 'unexpected format'
                    ? {}
                    : { data: [], nextCursor: 'same' },
              }
        )
      }
    })
    expect(await discover('codex', '/agent', '/project')).toEqual([])
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('handles a Claude initialization error', async () => {
    probe((message, respond) =>
      respond({
        type: 'control_response',
        response: {
          request_id: message.request_id,
          subtype: 'error',
          error: 'private diagnostic',
        },
      })
    )
    expect(await discover('claude', '/agent', '/project')).toEqual([])
  })

  it('handles process and stdin errors without warnings', async () => {
    const child = probe(() => child.stdin.emit('error', new Error('EPIPE')))
    expect(await discover('codex', '/agent', '/project')).toEqual([])
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    child.kill.mockClear()
    const failed = probe(() => failed.emit('error', new Error('ENOENT')))
    expect(await discover('codex', '/agent', '/project')).toEqual([])
    expect(Log.warn).not.toHaveBeenCalled()
    expect(Log.error).not.toHaveBeenCalled()
  })

  it('handles a thrown spawn error and an early process exit', async () => {
    crossSpawn.mockImplementation(() => {
      throw new Error('spawn failed')
    })
    expect(await discover('codex', '/agent', '/project')).toEqual([])
    const child = probe(() => child.emit('close', 1, null))
    expect(await discover('codex', '/agent', '/project')).toEqual([])
  })

  it('bounds output from both stdout and stderr', async () => {
    const child = probe(() => {
      child.stdout.emit('data', ' '.repeat(10 * 1024 * 1024))
      child.stderr.emit('data', Buffer.alloc(11 * 1024 * 1024))
    })
    expect(await discover('codex', '/agent', '/project')).toEqual([])
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('bounds the whole probe and force-kills a process that ignores termination', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const child = probe(() => {})
    child.kill.mockImplementation((signal) => {
      if (signal === 'SIGKILL')
        process.nextTick(() => child.emit('close', null, signal))
      return true
    })
    const result = discover('codex', '/agent', '/project')
    await new Promise<void>((resolve) => process.nextTick(resolve))
    jest.advanceTimersByTime(5000)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    jest.advanceTimersByTime(250)
    expect(await result).toEqual([])
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(jest.getTimerCount()).toBe(0)
  })

  it('cancels a running probe through its abort signal', async () => {
    const controller = new AbortController()
    const child = probe(() => controller.abort())
    expect(
      await discover('claude', '/agent', '/project', controller.signal)
    ).toBeNull()
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('does not spawn a probe whose signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    expect(
      await discover('codex', '/agent', '/project', controller.signal)
    ).toBeNull()
    expect(crossSpawn).not.toHaveBeenCalled()
  })

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'cancels and removes listeners on %s',
    async (signal) => {
      const initial = process.listenerCount(signal)
      // Jest's process.on is bound to the host process; its copied emitter
      // does not dispatch those listeners through process.emit.
      const child = probe(() => {
        const listener = process.listeners(signal).at(-1)!
        listener(signal)
      })
      expect(await discover('codex', '/agent', '/project')).toBeNull()
      expect(child.kill).toHaveBeenCalledWith('SIGTERM')
      expect(process.listenerCount(signal)).toBe(initial)
    }
  )
})
