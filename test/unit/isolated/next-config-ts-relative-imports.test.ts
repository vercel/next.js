/* eslint-env jest */
import { spawnSync } from 'child_process'
import { join } from 'path'
import { PHASE_PRODUCTION_BUILD } from 'next/constants'

const resolveData = join(__dirname, '_resolvedata')
const configDir = join(resolveData, 'typescript-config-relative-import')

// Under jest, loadConfig() loads next.config.ts with jest's require() instead
// of transpileConfig(), so the SWC require hook is only exercised in a real
// Node.js process. A child process also gives each case its own cwd and a
// clean module cache.
function loadConfigFrom(cwd: string, setup = '', check = '') {
  const script = `
    ${setup}
    const loadConfig = require(${JSON.stringify(
      require.resolve('next/dist/server/config')
    )}).default
    loadConfig(${JSON.stringify(PHASE_PRODUCTION_BUILD)}, ${JSON.stringify(
      configDir
    )}).then(
      (config) => {
        console.log('RESULT=' + JSON.stringify(config.__test__relativeImport))
        ${check}
      },
      (err) => {
        console.error(err)
        process.exit(1)
      }
    )
  `
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Force the SWC transpile path rather than Node.js native type stripping.
    __NEXT_NODE_NATIVE_TS_LOADER_ENABLED: 'false',
  }
  delete env.__NEXT_TEST_MODE

  const result = spawnSync(process.execPath, ['-e', script], {
    cwd,
    env,
    encoding: 'utf8',
  })
  const match = /^RESULT=(.*)$/m.exec(result.stdout)
  return {
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
    value: match ? JSON.parse(match[1]) : undefined,
  }
}

describe('next.config.ts relative imports', () => {
  it('should resolve relative imports when cwd is the config directory', () => {
    const result = loadConfigFrom(configDir)
    expect(result.stderr).not.toContain('Cannot find module')
    expect(result.value).toBe('config-dir')
  })

  it('should resolve relative imports from the config directory when cwd is elsewhere', () => {
    // cwd has no ./lib/origin, so resolving against cwd throws MODULE_NOT_FOUND
    const result = loadConfigFrom(resolveData)
    expect(result.stderr).not.toContain('Cannot find module')
    expect(result.value).toBe('config-dir')
  })

  it('should not resolve relative imports from cwd when cwd has a matching file', () => {
    // cwd has its own ./lib/origin, which must not be loaded instead
    const result = loadConfigFrom(
      join(resolveData, 'typescript-config-relative-import-cwd')
    )
    expect(result.stderr).not.toContain('Cannot find module')
    expect(result.value).toBe('config-dir')
  })

  it('should restore existing require extension handlers after loading next.config.ts', () => {
    // Use a sentinel .mjs handler so this also covers Node versions where
    // require(esm) does not register a handler in require.extensions.
    const result = loadConfigFrom(
      configDir,
      `
        const sentinelCtsHook = () => {}
        const sentinelMjsHook = () => {}
        require.extensions['.cts'] = sentinelCtsHook
        require.extensions['.mjs'] = sentinelMjsHook
      `,
      `
        console.log(
          'CTS_HOOK_RESTORED=' + (require.extensions['.cts'] === sentinelCtsHook)
        )
        console.log(
          'MJS_HOOK_RESTORED=' + (require.extensions['.mjs'] === sentinelMjsHook)
        )
      `
    )
    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain('Cannot find module')
    expect(result.stdout).toMatch(/^CTS_HOOK_RESTORED=true$/m)
    expect(result.stdout).toMatch(/^MJS_HOOK_RESTORED=true$/m)
  })
})
