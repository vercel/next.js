import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  getJestSWCOptions,
  getLoaderSWCOptions,
} from 'next/dist/build/swc/options'
import { getTurbopackSwcPluginRequest } from '../../packages/next/src/lib/turbopack-root'

describe('Turbopack SWC plugin requests', () => {
  let workspace: string
  let root: string
  let project: string

  beforeEach(() => {
    workspace = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'swc-plugin-path-'))
    )
    root = path.join(workspace, 'repo')
    project = path.join(root, 'app')
    fs.mkdirSync(project, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  it.each([
    './plugin.wasm',
    '../plugin.wasm',
    '@swc/plugin-name',
    'plugin-name',
  ])('preserves %s', (plugin) => {
    expect(getTurbopackSwcPluginRequest(plugin, root, project)).toBe(plugin)
  })

  it('converts an absolute file to a project-relative request', () => {
    const plugin = path.join(project, 'plugins', 'plugin.wasm')
    expect(getTurbopackSwcPluginRequest(plugin, root, project)).toBe(
      './plugins/plugin.wasm'
    )
  })

  it('converts the resolved entry of a hoisted plugin package', () => {
    const packageDir = path.join(root, 'node_modules', 'test-swc-plugin')
    fs.mkdirSync(packageDir, { recursive: true })
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ main: './plugin.wasm' })
    )
    fs.writeFileSync(path.join(packageDir, 'plugin.wasm'), '')
    const plugin = require.resolve('test-swc-plugin', { paths: [project] })
    expect(getTurbopackSwcPluginRequest(plugin, root, project)).toBe(
      './../node_modules/test-swc-plugin/plugin.wasm'
    )
  })

  it('converts the resolved entry of a plugin in the pnpm virtual store', () => {
    const storePath =
      'node_modules/.pnpm/test-swc-plugin@1.0.0/node_modules/test-swc-plugin'
    const packageDir = path.join(root, storePath)
    fs.mkdirSync(packageDir, { recursive: true })
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ main: './plugin.wasm' })
    )
    fs.writeFileSync(path.join(packageDir, 'plugin.wasm'), '')
    const modulesDir = path.join(project, 'node_modules')
    fs.mkdirSync(modulesDir)
    fs.symlinkSync(
      packageDir,
      path.join(modulesDir, 'test-swc-plugin'),
      'junction'
    )

    const plugin = require.resolve('test-swc-plugin', { paths: [project] })
    expect(getTurbopackSwcPluginRequest(plugin, root, project)).toBe(
      `./../${storePath}/plugin.wasm`
    )
  })

  it('normalizes parent segments in an absolute path within the root', () => {
    const plugin = [project, '..', 'plugins', 'plugin.wasm'].join(path.sep)
    expect(getTurbopackSwcPluginRequest(plugin, root, project)).toBe(
      './../plugins/plugin.wasm'
    )
  })

  it('keeps absolute plugin entries in Webpack and Jest SWC options', () => {
    const plugin = path.join(project, 'plugin.wasm')
    fs.writeFileSync(plugin, '')
    const swcPlugins: [string, Record<string, unknown>][] = [
      [plugin, { enabled: true }],
    ]
    const options = {
      filename: path.join(project, 'index.js'),
      configDir: project,
      isServer: true,
      esm: false,
      swcPlugins,
      compilerOptions: undefined,
      jsConfig: undefined,
      serverReferenceHashSalt: '',
    }
    expect(getJestSWCOptions(options).jsc.experimental.plugins).toEqual(
      options.swcPlugins
    )
    const webpack = getLoaderSWCOptions({
      ...options,
      development: false,
      hasReactRefresh: false,
      isPageFile: false,
      modularizeImports: undefined,
      supportedBrowsers: undefined,
      swcCacheDir: path.join(project, '.next', 'cache'),
      relativeFilePathFromRoot: 'index.js',
      cacheHandlers: undefined,
    })
    expect(webpack.jsc.experimental.plugins).toEqual(options.swcPlugins)
  })

  it('preserves an in-root link for the native resolver to follow', () => {
    const store = path.join(root, 'store')
    fs.mkdirSync(store)
    const link = path.join(project, 'plugins')
    fs.symlinkSync(store, link, 'junction')
    expect(
      getTurbopackSwcPluginRequest(
        path.join(link, 'plugin.wasm'),
        root,
        project
      )
    ).toBe('./plugins/plugin.wasm')
  })

  it('accepts a symlink spelling of the canonical project directory', () => {
    fs.writeFileSync(path.join(project, 'plugin.wasm'), '')
    const link = path.join(workspace, 'project-link')
    fs.symlinkSync(project, link, 'junction')
    expect(
      getTurbopackSwcPluginRequest(
        path.join(link, 'plugin.wasm'),
        root,
        project
      )
    ).toBe('./plugin.wasm')
  })

  it('rejects a path outside the root, including a sibling with the same prefix', () => {
    const plugin = path.join(root + '-other', 'plugin.wasm')
    expect(() => getTurbopackSwcPluginRequest(plugin, root, project)).toThrow(
      'is not inside the Turbopack root directory'
    )
    expect(() => getTurbopackSwcPluginRequest(plugin, root, project)).toThrow(
      'Learn more: https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopack#root-directory'
    )
  })

  const describeWindows =
    process.platform === 'win32' ? describe : describe.skip

  describeWindows('Windows volume paths', () => {
    it('accepts mixed separators and a different drive-letter case', () => {
      const mixed =
        project[0].toLowerCase() + project.slice(1) + '/plugins\\plugin.wasm'
      expect(getTurbopackSwcPluginRequest(mixed, root, project)).toBe(
        './plugins/plugin.wasm'
      )
    })

    it('rejects an absolute path on another drive', () => {
      const drive = root[0].toUpperCase() === 'C' ? 'D' : 'C'
      expect(() =>
        getTurbopackSwcPluginRequest(`${drive}:\\plugin.wasm`, root, project)
      ).toThrow('is not inside the Turbopack root directory')
    })
  })
})
