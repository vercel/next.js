import type { ChildProcess } from 'child_process'
import type { Server } from 'http'
import { copyFile, mkdir, readFile, rm, symlink, writeFile } from 'fs/promises'
import { join } from 'path'
import execa from 'execa'
import { isNextDeploy, nextTestSetup } from 'e2e-utils'
import { observeRemoteScripts } from '../../../lib/observe-federation-remote-scripts'
import {
  fetchViaHTTP,
  findPort,
  killApp,
  launchApp,
  nextStart,
  retry,
  startStaticServer,
} from 'next-test-utils'

// A second local server cannot be reached from a deployed Next.js fixture.
// Cache Components does not currently expose the project-global container endpoint.
const describeTurbopack =
  process.env.IS_TURBOPACK_TEST &&
  !process.env.__NEXT_CACHE_COMPONENTS &&
  !isNextDeploy
    ? describe
    : describe.skip

const buildScript = join(__dirname, 'build-rspack.mjs')
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number)
const useCompatibleNode =
  process.env.NEXT_TEST_FORCE_RSPACK_NODE === '1' ||
  !(
    (nodeMajor === 20 && nodeMinor >= 19) ||
    (nodeMajor === 22 && nodeMinor >= 12) ||
    nodeMajor >= 23
  )
const compatibleNodePackage =
  process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)
    ? `node-linux-${process.arch}`
    : process.platform === 'win32' && process.arch === 'x64'
      ? 'node-win-x64'
      : undefined
const rspackDependencies = {
  '@rspack/core': '2.0.4',
  '@module-federation/runtime-tools': '2.9.0',
  ...(useCompatibleNode && compatibleNodePackage
    ? { [compatibleNodePackage]: '20.19.5' }
    : {}),
}

async function buildRspack(
  testDir: string,
  kind: 'remote' | 'host',
  context: string,
  output: string,
  url: string,
  worker = false
) {
  const target = join(testDir, 'build-rspack.mjs')
  await writeFile(target, await readFile(buildScript))
  if (useCompatibleNode && !compatibleNodePackage) {
    throw new Error(
      `Rspack 2.0.4 needs Node 20.19+; no test binary is configured for ${process.platform}/${process.arch}`
    )
  }
  const nodeExecutable = useCompatibleNode
    ? join(
        testDir,
        'node_modules',
        compatibleNodePackage!,
        'bin',
        process.platform === 'win32' ? 'node.exe' : 'node'
      )
    : process.execPath
  await execa(
    nodeExecutable,
    [target, kind, context, output, url, worker ? 'worker' : 'browser'],
    { cwd: testDir }
  )
}

function stopStaticServer(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
    // Enhanced remotes may retain active connections after the browser has closed.
    server.closeAllConnections()
  })
}

describeTurbopack('Turbopack host and Rspack v2 remote', () => {
  const { next, isNextDev } = nextTestSetup({
    files: join(__dirname, '../turbopack-module-federation-webpack-remote'),
    dependencies: rspackDependencies,
    skipStart: true,
    skipDeployment: true,
  })
  let remoteServer: Server
  let remoteOrigin: string
  let remoteOutput: string
  let sharedPackage: string

  function rejectedRemoteEntry(runtime: 'nodejs' | 'edge') {
    const pathname = `/server-federation-${runtime}`
    return {
      pathname,
      file: `app${pathname}/route.js`,
      source: `import { message } from 'catalog/message'
        export const runtime = '${runtime}'
        export function GET() { return new Response(message) }`,
    }
  }

  beforeAll(async () => {
    const port = await findPort()
    remoteOrigin = `http://localhost:${port}`
    remoteOutput = join(next.testDir, 'rspack-remote-dist')
    sharedPackage = join(next.testDir, 'node_modules', 'default-shared')
    await mkdir(sharedPackage, { recursive: true })
    await writeFile(
      join(sharedPackage, 'package.json'),
      JSON.stringify({
        name: 'default-shared',
        version: '1.0.0',
        main: 'index.js',
      })
    )
    await writeFile(
      join(sharedPackage, 'index.js'),
      `export const value = 'default shared fallback'`
    )
    const context = join(next.testDir, 'remote')
    await buildRspack(
      next.testDir,
      'remote',
      context,
      join(remoteOutput, 'browser'),
      remoteOrigin
    )
    await buildRspack(
      next.testDir,
      'remote',
      context,
      join(remoteOutput, 'worker'),
      remoteOrigin,
      true
    )
    await copyFile(
      join(next.testDir, 'public/no-container.js'),
      join(remoteOutput, 'no-container.js')
    )
    remoteServer = await startStaticServer(remoteOutput, undefined, port)
    process.env.MF_REMOTE_ORIGIN = remoteOrigin
    process.env.NEXT_PUBLIC_MF_REMOTE_ORIGIN = remoteOrigin
    await next.patchFile(
      'node_modules/shared-value/package.json',
      JSON.stringify({
        name: 'shared-value',
        version: '1.2.0',
        main: 'index.js',
      })
    )
    await next.patchFile(
      'node_modules/shared-value/index.js',
      'exports.value = "Turbopack host sharing"'
    )
    await next.patchFile(
      'node_modules/aliased-shared-provider/package.json',
      JSON.stringify({
        name: 'aliased-shared-provider',
        version: '2.1.0',
        main: 'index.js',
      })
    )
    await next.patchFile(
      'node_modules/aliased-shared-provider/index.js',
      'exports.value = "2.x provider chosen by the client resolver"'
    )
    if (isNextDev) {
      for (const runtime of ['nodejs', 'edge'] as const) {
        const { file, source } = rejectedRemoteEntry(runtime)
        await next.patchFile(file, source)
      }
    }
    await next.start()
  })

  afterAll(async () => {
    if (remoteServer) {
      await stopStaticServer(remoteServer)
    }
    if (sharedPackage) await rm(sharedPackage, { recursive: true, force: true })
    delete process.env.MF_REMOTE_ORIGIN
    delete process.env.NEXT_PUBLIC_MF_REMOTE_ORIGIN
  })

  it('loads exposed JS, React and worker modules with shared versions', async () => {
    const browser = await next.browser('/', {
      beforePageLoad: observeRemoteScripts(
        `${remoteOrigin}/browser/remoteEntry.js`
      ),
    })
    await browser.waitForElementByCss('#remote-message[data-settled="true"]')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Turbopack host sharing'
      )
      expect(await browser.elementByCss('#remote-react-component').text()).toBe(
        'next/dynamic from webpack remote'
      )
      expect(await browser.elementByCss('#aliased-provider').text()).toBe(
        '2.x provider chosen by the client resolver'
      )
      expect(await browser.elementByCss('#host-shared-message').text()).toBe(
        'Turbopack host sharing'
      )
      expect(await browser.elementByCss('#shared-message').text()).toBe(
        'webpack remote sharing'
      )
      expect(await browser.elementByCss('#remote-shared-message').text()).toBe(
        'webpack remote sharing'
      )
      expect(await browser.elementByCss('#strict-error').text()).toContain(
        'No satisfying shared module for remote-shared'
      )
      expect(await browser.elementByCss('#fallback-message').text()).toBe(
        'local fallback sharing'
      )
      expect(await browser.elementByCss('#default-shared-message').text()).toBe(
        'default shared fallback'
      )
      expect(await browser.elementByCss('#worker-message').text()).toBe(
        'hello from webpack fallback'
      )
      expect(
        await browser.eval('window.__countFederationRemoteScripts()')
      ).toBe(1)
      expect(await browser.elementByCss('#union-range').text()).toBe(
        'range v1.5.0'
      )
      expect(await browser.elementByCss('#hyphen-range').text()).toBe(
        'range v2.3.0'
      )
      expect(await browser.elementByCss('#caret-range').text()).toBe(
        'range v1.5.0'
      )
      expect(await browser.elementByCss('#prefix-fallback').text()).toBe(
        'prefix fallback sharing'
      )
      expect(await browser.elementByCss('#eager-value').text()).toBe(
        'eager local sharing'
      )
    }, 15_000)
    const chunks = await browser.eval(
      `performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => name.startsWith(${JSON.stringify(remoteOrigin + '/browser/')}) && !name.endsWith('remoteEntry.js'))`
    )
    expect(chunks).not.toEqual([])
  })

  it('loads a rebuilt Rspack remote after a browser reload', async () => {
    const browser = await next.browser('/')
    await browser.waitForElementByCss('#remote-message[data-settled="true"]')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Turbopack host sharing'
      )
    }, 15_000)
    await next.patchFile(
      'remote/message.js',
      `import { value } from 'shared-value'
import { value as remoteShared } from 'remote-shared'
export const message = \`updated from \${value}\`
export { remoteShared }
`
    )
    await buildRspack(
      next.testDir,
      'remote',
      join(next.testDir, 'remote'),
      join(remoteOutput, 'browser'),
      remoteOrigin
    )
    await browser.refresh()
    await browser.waitForElementByCss('#remote-message[data-settled="true"]')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'updated from Turbopack host sharing'
      )
    }, 15_000)
  })

  it('rejects imports in Node and Edge server code', async () => {
    const diagnostic =
      'Module Federation remotes are only supported in browser client code'
    for (const runtime of ['nodejs', 'edge'] as const) {
      const { pathname, file, source } = rejectedRemoteEntry(runtime)
      if (isNextDev) {
        const outputStart = next.cliOutput.length
        expect((await next.fetch(pathname)).status).toBe(500)
        await retry(() => {
          expect(next.cliOutput.slice(outputStart)).toContain(diagnostic)
        })
      } else {
        await next.patchFile(file, source, async () => {
          await next.stop()
          const build = await next.build()
          expect(build.exitCode).not.toBe(0)
          expect(build.cliOutput).toContain(diagnostic)
        })
      }
    }
  })
})

describeTurbopack('Rspack v2 host and Turbopack remote', () => {
  const { next, isNextDev } = nextTestSetup({
    files: join(__dirname, '../turbopack-module-federation-next-remote'),
    dependencies: rspackDependencies,
    skipStart: true,
    skipDeployment: true,
  })
  let remoteServer: ChildProcess
  let remoteOrigin: string
  let rspackHostServer: Server
  let rspackHostOrigin: string

  beforeAll(async () => {
    const remotePort = await findPort()
    remoteOrigin = `http://localhost:${remotePort}`
    const remoteDir = join(next.testDir, 'remote')
    await symlink(
      join(next.testDir, 'node_modules'),
      join(remoteDir, 'node_modules')
    )
    if (isNextDev) {
      remoteServer = await launchApp(remoteDir, remotePort)
    } else {
      await execa(
        'node',
        [join(next.testDir, 'node_modules/next/dist/bin/next'), 'build'],
        {
          cwd: remoteDir,
          env: {
            ...process.env,
            NEXT_TEST_MODE: undefined,
            NODE_ENV: undefined as NodeJS.ProcessEnv['NODE_ENV'],
            __NEXT_SHOW_IGNORE_LISTED: 'true',
          },
        }
      )
      remoteServer = await nextStart(remoteDir, remotePort, {
        disableAutoSkewProtection: true,
      })
    }
    const response = await fetchViaHTTP(remotePort, '/')
    if (response.status !== 200) {
      throw new Error(`Remote server returned status ${response.status}`)
    }
    process.env.MF_REMOTE_URL = `${remoteOrigin}/_next/static/nested/nextRemote.js`

    const hostPort = await findPort()
    rspackHostOrigin = `http://localhost:${hostPort}`
    const hostOutput = join(next.testDir, 'rspack-v2-host-dist')
    await buildRspack(
      next.testDir,
      'host',
      join(next.testDir, 'webpack-host'),
      hostOutput,
      process.env.MF_REMOTE_URL
    )
    await writeFile(
      join(hostOutput, 'index.html'),
      '<p id="webpack-message">loading</p><script src="/main.js"></script>'
    )
    rspackHostServer = await startStaticServer(hostOutput, undefined, hostPort)
    await next.start()
  })

  afterAll(async () => {
    if (rspackHostServer) {
      await stopStaticServer(rspackHostServer)
    }
    if (remoteServer) await killApp(remoteServer)
    delete process.env.MF_REMOTE_URL
  })

  it('loads a Turbopack expose from an enhanced Rspack host', async () => {
    const browser = await next.browser('/', { baseUrl: rspackHostOrigin })
    await retry(async () => {
      expect(await browser.elementByCss('#webpack-message').text()).toBe(
        'hello from Next.js'
      )
      expect(await browser.elementByCss('#next-remote-react').text()).toBe(
        'React hook from Next.js remote'
      )
      expect(
        await browser.elementByCss('#next-remote-shared-value').text()
      ).toBe('Rspack host shared value')
    }, 15_000)
    const assets = await browser.eval(
      `performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => name.startsWith(${JSON.stringify(remoteOrigin + '/_next/static/chunks/mf/')}) && !name.endsWith('nextRemote.js'))`
    )
    expect(assets).not.toEqual([])
  })
})
