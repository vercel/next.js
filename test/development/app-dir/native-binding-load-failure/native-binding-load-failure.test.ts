import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { isRspack, nextTestSetup } from 'e2e-utils'
import { shouldUseTurbopack } from 'next-test-utils'

const LOAD_ERROR = 'simulated native addon load failure'

// The suite controls which bindings are loaded, so it can't run with the bindings forced to WASM.
// @force-gate !wasm
describe('native-binding-load-failure', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    startArgs: shouldUseTurbopack() || isRspack ? [] : ['--webpack'],
    dependencies: {
      '@next/swc-wasm-nodejs': 'canary',
    },
  })

  // The package is moved out of `node_modules`, and only put back for the tests
  // that need it to be installed.
  let installedWasmPackage: string
  let wasmPackageCopy: string

  beforeAll(() => {
    installedWasmPackage = path.join(
      next.testDir,
      'node_modules/@next/swc-wasm-nodejs'
    )
    wasmPackageCopy = path.join(next.testDir, 'swc-wasm-nodejs-copy')
    fs.cpSync(fs.realpathSync(installedWasmPackage), wasmPackageCopy, {
      recursive: true,
    })
  })

  function getEnv(preload: string, wasm: 'present' | 'absent' | 'disabled') {
    const env: Record<string, string> = {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ./${preload}`,
    }
    fs.rmSync(installedWasmPackage, { recursive: true, force: true })
    if (wasm === 'present') {
      fs.cpSync(wasmPackageCopy, installedWasmPackage, { recursive: true })
      env.NEXT_TEST_WASM_DIR = installedWasmPackage
    } else if (wasm === 'disabled') {
      env.NEXT_DISABLE_SWC_WASM = '1'
    } else {
      // Next.js downloads the package into its own directory. Serve it from the
      // download cache so that the test doesn't depend on the current version
      // being published.
      const nextDir = fs.realpathSync(
        path.join(next.testDir, 'node_modules/next')
      )
      const { version } = JSON.parse(
        fs.readFileSync(path.join(nextDir, 'package.json'), 'utf8')
      )
      fs.rmSync(path.join(nextDir, 'wasm'), { recursive: true, force: true })

      const cacheDir = path.join(next.testDir, 'swc-cache')
      const packageDir = path.join(cacheDir, 'package')
      fs.rmSync(cacheDir, { recursive: true, force: true })
      fs.cpSync(wasmPackageCopy, packageDir, { recursive: true })
      execFileSync(
        'tar',
        ['-czf', `swc-wasm-nodejs-${version}.tgz`, 'package'],
        { cwd: cacheDir }
      )
      env.NEXT_SWC_PATH = cacheDir
    }
    return env
  }

  if (isTurbopack) {
    it.each(['present', 'absent', 'disabled'] as const)(
      'fails with the native load error when the WASM bindings are %s',
      async (wasm) => {
        const { code, cliOutput } = await next.runCommand(
          ['dev', '--port', '0'],
          { env: getEnv('fail-native-bindings.cjs', wasm) }
        )

        expect(code).toBe(1)
        expect(cliOutput).toContain(
          'Failed to load the native Next.js bindings'
        )
        expect(cliOutput).toContain(LOAD_ERROR)
        expect(cliOutput).toContain('Node.js binary')
        expect(cliOutput).not.toContain('is not supported on this platform')
        expect(cliOutput).not.toContain('--webpack')
      }
    )

    it('still recommends webpack on a platform without native bindings', async () => {
      const { code, cliOutput } = await next.runCommand(
        ['dev', '--port', '0'],
        { env: getEnv('unsupported-platform.cjs', 'present') }
      )

      expect(code).toBe(1)
      expect(cliOutput).toContain('Turbopack is not supported on this platform')
      expect(cliOutput).toContain('next dev --webpack')
      expect(cliOutput).not.toContain(
        'Failed to load the native Next.js bindings'
      )
    })
  } else {
    afterEach(() => next.stop())

    it.each(['present', 'absent'] as const)(
      'warns and starts on WASM when the WASM bindings are %s',
      async (wasm) => {
        await next.start({ env: getEnv('fail-native-bindings.cjs', wasm) })

        const $ = await next.render$('/')
        expect($('p').text()).toBe('hello world')

        const { cliOutput } = next
        expect(cliOutput).toContain(
          'Failed to load the native Next.js bindings'
        )
        expect(cliOutput).toContain(LOAD_ERROR)
        expect(cliOutput).toContain('Node.js binary')
        expect(cliOutput).toContain('WebAssembly')
      }
    )
  }
})
