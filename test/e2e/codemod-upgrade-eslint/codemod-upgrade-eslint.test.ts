import 'e2e-utils'
import crypto from 'crypto'
import { execFile } from 'child_process'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import zlib from 'zlib'

const execFileAsync = promisify(execFile)

const codemodBin = path.join(
  __dirname,
  '../../../packages/next-codemod/bin/next-codemod.js'
)

// The repo's pnpm pin, reused in pnpm fixtures so Corepack resolves pnpm from
// its cache rather than downloading a new version through the mock registry.
const repoPackageManager: string | undefined = (() => {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8')
    ).packageManager
  } catch {
    return undefined
  }
})()

interface FakePackageVersion {
  version: string
  peerDependencies?: Record<string, string>
}

function createPackageTarball(packageJson: Record<string, unknown>): Buffer {
  const content = Buffer.from(JSON.stringify(packageJson, null, 2) + '\n')
  const header = Buffer.alloc(512, 0)

  header.write('package/package.json', 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(
    content.length.toString(8).padStart(11, '0') + '\0',
    124,
    12,
    'ascii'
  )
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(' ', 148, 156, 'ascii')
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')

  let checksum = 0
  for (let i = 0; i < 512; i++) {
    checksum += header[i]
  }
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')

  const padLength = (512 - (content.length % 512)) % 512
  const tar = Buffer.concat([
    header,
    content,
    Buffer.alloc(padLength, 0),
    Buffer.alloc(1024, 0),
  ])
  return zlib.gzipSync(tar)
}

async function startMockRegistry(
  packages: Record<string, FakePackageVersion[]>
): Promise<{ url: string; close: () => Promise<void> }> {
  const tarballs = new Map<string, Buffer>()
  const packuments = new Map<string, string>()

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0]
    if (reqPath.startsWith('/-/tarball/')) {
      const tgz = tarballs.get(reqPath)
      if (!tgz) {
        res.statusCode = 404
        res.end('Not found')
        return
      }
      res.setHeader('Content-Type', 'application/octet-stream')
      res.end(tgz)
      return
    }

    const pkgName = decodeURIComponent(reqPath.slice(1))
    const packument = packuments.get(pkgName)
    if (!packument) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(packument)
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock registry server')
  }
  const url = `http://127.0.0.1:${address.port}`
  const publishedAt = '2025-01-01T00:00:00.000Z'

  for (const [name, versions] of Object.entries(packages)) {
    const versionsMap: Record<string, Record<string, unknown>> = {}
    const timeMap: Record<string, string> = {
      created: publishedAt,
      modified: publishedAt,
    }
    for (const entry of versions) {
      const pkgJson: Record<string, unknown> = {
        name,
        version: entry.version,
        ...(entry.peerDependencies
          ? { peerDependencies: entry.peerDependencies }
          : {}),
      }
      const tgz = createPackageTarball(pkgJson)
      const tarballPath = `/-/tarball/${encodeURIComponent(name)}-${entry.version}.tgz`
      tarballs.set(tarballPath, tgz)
      const shasum = crypto.createHash('sha1').update(tgz).digest('hex')
      const integrity =
        'sha512-' + crypto.createHash('sha512').update(tgz).digest('base64')
      versionsMap[entry.version] = {
        ...pkgJson,
        dist: {
          tarball: `${url}${tarballPath}`,
          shasum,
          integrity,
        },
      }
      timeMap[entry.version] = publishedAt
    }

    const latestVersion =
      versions.filter((v) => !v.version.includes('-')).at(-1)?.version ??
      versions.at(-1)!.version

    packuments.set(
      name,
      JSON.stringify({
        name,
        'dist-tags': { latest: latestVersion },
        versions: versionsMap,
        time: timeMap,
      })
    )
  }

  return {
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

function cleanEnv(registryUrl: string, cacheRoot: string): NodeJS.ProcessEnv {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (
      key.toLowerCase().startsWith('npm_config_') ||
      key.toLowerCase().startsWith('pnpm_') ||
      key === 'NODE_PATH' ||
      key === 'CI' ||
      key === 'GITHUB_ACTIONS' ||
      key === 'CONTINUOUS_INTEGRATION'
    ) {
      continue
    }
    env[key] = value
  }
  env.npm_config_registry = registryUrl
  env.npm_config_cache = path.join(cacheRoot, 'npm-cache')
  env.npm_config_audit = 'false'
  env.npm_config_fund = 'false'
  env.npm_config_update_notifier = 'false'
  return env as NodeJS.ProcessEnv
}

async function execPackageManager(
  pm: 'npm' | 'pnpm',
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
) {
  const command = process.platform === 'win32' ? `${pm}.cmd` : pm
  return execFileAsync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
}

function readJson(filePath: string) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

// This test runs the local @next/codemod CLI against a local registry, which
// deployments cannot expose.
// @force-gate !deploy
describe('codemod upgrade eslint e2e', () => {
  let registry: { url: string; close: () => Promise<void> }
  let tempRoot: string

  beforeAll(async () => {
    registry = await startMockRegistry({
      next: [
        {
          version: '15.4.0',
          peerDependencies: { react: '^18.2.0 || ^19.0.0' },
        },
        {
          version: '15.5.2',
          peerDependencies: { react: '^18.2.0 || ^19.0.0' },
        },
        {
          version: '16.4.6',
          peerDependencies: { react: '^18.2.0 || ^19.0.0' },
        },
        {
          version: '16.5.2',
          peerDependencies: { react: '^18.2.0 || ^19.0.0' },
        },
      ],
      react: [{ version: '19.2.0' }],
      'react-dom': [{ version: '19.2.0' }],
      'eslint-config-next': [
        {
          version: '15.4.0',
          peerDependencies: { eslint: '^7.23.0 || ^8.0.0 || ^9.0.0' },
        },
        {
          version: '15.5.2',
          peerDependencies: { eslint: '^7.23.0 || ^8.0.0 || ^9.0.0' },
        },
        {
          version: '16.4.6',
          peerDependencies: { eslint: '>=9.0.0' },
        },
        {
          version: '16.5.2',
          peerDependencies: { eslint: '>=9.0.0' },
        },
      ],
      eslint: [
        { version: '8.57.1' },
        { version: '9.0.0' },
        { version: '9.39.5' },
        { version: '10.0.0-rc.0' },
        { version: '10.0.0' },
      ],
    })
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codemod-upgrade-e2e-'))
  })

  afterAll(async () => {
    if (registry) {
      await registry.close()
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  async function createFixture(options: {
    name: string
    packageManager: 'npm' | 'pnpm'
    nextVersion: string
    eslintSpecifier: string
    scripts?: Record<string, string>
    initialInstallArgs?: string[]
  }) {
    const projectDir = fs.mkdtempSync(path.join(tempRoot, `${options.name}-`))
    const env = cleanEnv(registry.url, tempRoot)
    if (options.packageManager === 'pnpm') {
      env.npm_config_store_dir = path.join(tempRoot, 'pnpm-store')
    }

    fs.mkdirSync(path.join(projectDir, 'app'), { recursive: true })
    fs.writeFileSync(
      path.join(projectDir, '.npmrc'),
      `registry=${registry.url}\n`
    )
    fs.writeFileSync(
      path.join(projectDir, 'package.json'),
      JSON.stringify(
        {
          name: options.name,
          version: '1.0.0',
          private: true,
          // Pin the repo's pnpm so Corepack reuses the cached pnpm instead of
          // downloading a new one (its binary fetch would hit the mock
          // registry and 404).
          ...(options.packageManager === 'pnpm' && repoPackageManager
            ? { packageManager: repoPackageManager }
            : {}),
          ...(options.scripts ? { scripts: options.scripts } : {}),
          dependencies: {
            next: options.nextVersion,
            react: '19.2.0',
            'react-dom': '19.2.0',
          },
          devDependencies: {
            eslint: options.eslintSpecifier,
            'eslint-config-next': options.nextVersion,
          },
        },
        null,
        2
      ) + '\n'
    )

    await execPackageManager(
      options.packageManager,
      ['install', ...(options.initialInstallArgs ?? [])],
      { cwd: projectDir, env }
    )

    return { projectDir, env }
  }

  async function runCodemodUpgrade(
    projectDir: string,
    env: NodeJS.ProcessEnv,
    extraArgs: string[] = [],
    targetNextVersion = '16.5.2'
  ) {
    await execFileAsync(
      process.execPath,
      [
        codemodBin,
        'upgrade',
        targetNextVersion,
        '--yes',
        '--skip-react-upgrade',
        ...extraArgs,
      ],
      {
        cwd: projectDir,
        env,
        encoding: 'utf8',
      }
    )
  }

  it('keeps compatible ESLint 10 during a real upgrade', async () => {
    const { projectDir, env } = await createFixture({
      name: 'keep-eslint-10',
      packageManager: 'npm',
      nextVersion: '16.4.6',
      eslintSpecifier: '10.0.0',
    })

    await runCodemodUpgrade(projectDir, env)

    const pkg = readJson(path.join(projectDir, 'package.json'))
    expect(pkg.dependencies.next).toBe('16.5.2')
    expect(pkg.devDependencies).toEqual({
      eslint: '10.0.0',
      'eslint-config-next': '16.5.2',
    })
    expect(
      readJson(path.join(projectDir, 'node_modules/eslint/package.json'))
        .version
    ).toBe('10.0.0')
    expect(
      readJson(path.join(projectDir, 'node_modules/next/package.json')).version
    ).toBe('16.5.2')
  })

  it('bumps overlapping eslint range before install so pnpm lockfile stays in sync after next-lint migration', async () => {
    const { projectDir, env } = await createFixture({
      name: 'overlap-range-pnpm',
      packageManager: 'pnpm',
      nextVersion: '15.4.0',
      eslintSpecifier: '^8.57.0 || ^9.0.0',
      scripts: { lint: 'next lint' },
    })

    await runCodemodUpgrade(projectDir, env, ['--skip-adoption'])

    const pkg = readJson(path.join(projectDir, 'package.json'))
    expect(pkg.dependencies.next).toBe('16.5.2')
    expect(pkg.scripts.lint).toBe('eslint .')
    expect(pkg.devDependencies).toEqual({
      eslint: '9.39.5',
      'eslint-config-next': '16.5.2',
    })
    expect(
      readJson(path.join(projectDir, 'node_modules/eslint/package.json'))
        .version
    ).toBe('9.39.5')

    // Lockfile must remain in sync with package.json after next-lint-to-eslint-cli.
    await expect(
      execPackageManager('pnpm', ['install', '--frozen-lockfile'], {
        cwd: projectDir,
        env,
      })
    ).resolves.toBeDefined()
  })

  it('bumps overlapping eslint range for a Next.js 15 target even though the peer range allows ESLint 8', async () => {
    const { projectDir, env } = await createFixture({
      name: 'overlap-range-next-15',
      packageManager: 'pnpm',
      nextVersion: '15.4.0',
      eslintSpecifier: '^8.57.0 || ^9.0.0',
      scripts: { lint: 'next lint' },
    })

    await runCodemodUpgrade(projectDir, env, ['--skip-adoption'], '15.5.2')

    const pkg = readJson(path.join(projectDir, 'package.json'))
    expect(pkg.dependencies.next).toBe('15.5.2')
    expect(pkg.scripts.lint).toBe('eslint .')
    expect(pkg.devDependencies).toEqual({
      eslint: '9.39.5',
      'eslint-config-next': '15.5.2',
    })
    expect(
      readJson(path.join(projectDir, 'node_modules/eslint/package.json'))
        .version
    ).toBe('9.39.5')

    await expect(
      execPackageManager('pnpm', ['install', '--frozen-lockfile'], {
        cwd: projectDir,
        env,
      })
    ).resolves.toBeDefined()
  })

  it('replaces prerelease eslint pin so strict peer installation succeeds', async () => {
    const { projectDir, env } = await createFixture({
      name: 'prerelease-pin-npm',
      packageManager: 'npm',
      nextVersion: '16.4.6',
      eslintSpecifier: '10.0.0-rc.0',
      initialInstallArgs: ['--legacy-peer-deps'],
    })

    // Upgrade runs strict `npm install` (no --legacy-peer-deps), which fails
    // if 10.0.0-rc.0 is retained against eslint-config-next's >=9.0.0 peer.
    await runCodemodUpgrade(projectDir, env)

    const pkg = readJson(path.join(projectDir, 'package.json'))
    expect(pkg.dependencies.next).toBe('16.5.2')
    expect(pkg.devDependencies).toEqual({
      eslint: '9.39.5',
      'eslint-config-next': '16.5.2',
    })
    expect(
      readJson(path.join(projectDir, 'node_modules/eslint/package.json'))
        .version
    ).toBe('9.39.5')
  })

  it('bumps incompatible ESLint 8 to the highest ESLint 9 release', async () => {
    const { projectDir, env } = await createFixture({
      name: 'bump-eslint-8',
      packageManager: 'npm',
      nextVersion: '16.4.6',
      eslintSpecifier: '^8',
      initialInstallArgs: ['--legacy-peer-deps'],
    })

    await runCodemodUpgrade(projectDir, env)

    const pkg = readJson(path.join(projectDir, 'package.json'))
    expect(pkg.dependencies.next).toBe('16.5.2')
    expect(pkg.devDependencies).toEqual({
      eslint: '9.39.5',
      'eslint-config-next': '16.5.2',
    })
    expect(
      readJson(path.join(projectDir, 'node_modules/eslint/package.json'))
        .version
    ).toBe('9.39.5')
  })
})
