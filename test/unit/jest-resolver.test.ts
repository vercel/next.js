import path from 'path'

const {
  createJestResolverConfig,
  getJestResolverConfig,
  setJestResolverConfig,
} = require('next/dist/build/jest/jest-resolver-config')
const {
  sync: resolve,
  async: resolveAsync,
} = require('next/dist/build/jest/resolver')

const rootDir = path.resolve('jest-resolver-project')

describe('next/jest resolver', () => {
  beforeEach(() => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      paths: {
        '*': ['src/*'],
        'alias/*': ['src/alias/*'],
      },
    })
  })

  it('resolves a local alias through a bare catch-all', () => {
    const defaultResolver = jest.fn((request: string) => {
      if (request === path.resolve(rootDir, 'src/foo')) {
        return '/resolved/foo'
      }
      throw new Error(`Cannot resolve ${request}`)
    })

    expect(
      resolve('foo', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/resolved/foo')
  })

  it('falls back to package resolution when the local target misses', () => {
    const defaultResolver = jest.fn((request: string) => {
      if (request === 'package/subpath') {
        return '/node_modules/package/subpath'
      }
      throw new Error(`Cannot resolve ${request}`)
    })

    expect(
      resolve('package/subpath', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/node_modules/package/subpath')
  })

  it('does not apply project aliases to node_modules issuers', () => {
    const defaultResolver = jest.fn((request: string) => {
      if (request === 'alias/foo') {
        return '/node_modules/alias/foo'
      }
      throw new Error(`Cannot resolve ${request}`)
    })

    expect(
      resolve('alias/foo', {
        basedir: path.resolve(rootDir, 'node_modules/package'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/node_modules/alias/foo')
    expect(defaultResolver).toHaveBeenCalledTimes(1)
  })

  it('does not match a wildcard pattern shorter than its literal parts', () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      paths: { 'foo*foo': ['src/*'] },
    })
    const defaultResolver = jest.fn((request: string) => `/resolved/${request}`)

    expect(
      resolve('foo', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe(`/resolved/${path.resolve(rootDir, 'foo')}`)
    expect(defaultResolver).toHaveBeenCalledTimes(1)
  })

  it('does not fall through to a broader pattern after the best match misses', () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      isImplicit: true,
      paths: {
        exact: ['missing/*'],
        '*': ['fallback/*'],
      },
    })
    const defaultResolver = jest.fn((request: string) => {
      if (request === 'exact') return '/package/exact'
      throw new Error(`Cannot resolve ${request}`)
    })

    expect(
      resolve('exact', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/package/exact')
    expect(defaultResolver).not.toHaveBeenCalledWith(
      path.resolve(rootDir, 'fallback/exact'),
      expect.anything()
    )
  })

  it('does not use an implicit baseUrl for unmatched bare imports', () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      isImplicit: true,
      paths: { '@/*': ['src/*'] },
    })
    const defaultResolver = jest.fn((request: string) => {
      if (request === 'foo') return '/package/foo'
      if (request === path.resolve(rootDir, 'foo')) return '/local/foo'
      throw new Error(`Cannot resolve ${request}`)
    })

    expect(
      resolve('foo', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/package/foo')
    expect(defaultResolver).toHaveBeenCalledTimes(1)
  })

  it('does not interpret replacement patterns in wildcard captures', () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      isImplicit: true,
      paths: { 'alias/*': ['src/*'] },
    })
    const expected = path.resolve(rootDir, 'src/$&')
    const defaultResolver = jest.fn((request: string) => {
      if (request === expected) return '/resolved/dollar'
      throw new Error(`Cannot resolve ${request}`)
    })

    expect(
      resolve('alias/$&', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/resolved/dollar')
  })

  it('keeps declaration order for equal-prefix wildcard patterns', () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      paths: {
        'foo/*': ['first/*'],
        'foo/*/bar': ['second/*'],
      },
    })
    const defaultResolver = jest.fn((request: string) => request)

    expect(
      resolve('foo/x/bar', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe(path.resolve(rootDir, 'first/x/bar'))
  })

  it('composes tsconfig paths with a custom resolver', () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      paths: { 'alias/*': ['src/alias/*'] },
      resolver: path.resolve(__dirname, 'fixtures/custom-jest-resolver.js'),
    })
    const defaultResolver = jest.fn((request: string) => {
      if (request === path.resolve(rootDir, 'src/alias/foo')) {
        return '/resolved/alias/foo'
      }
      throw new Error(`Cannot resolve ${request}`)
    })

    expect(
      resolve('alias/foo', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/resolved/alias/foo')
    expect(
      resolve('custom-package', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/custom/resolved')
  })

  it('keeps the custom resolver for issuers outside the project dir', () => {
    const monorepoRoot = path.resolve(rootDir, '..', 'custom-resolver-monorepo')
    const projectDir = path.resolve(monorepoRoot, 'app')
    setJestResolverConfig(projectDir, {
      baseUrl: projectDir,
      paths: { '@/*': ['src/*'] },
      resolver: path.resolve(__dirname, 'fixtures/custom-jest-resolver.js'),
    })
    const defaultResolver = jest.fn((request: string) => {
      throw new Error(`Cannot resolve ${request}`)
    })

    expect(
      resolve('custom-package', {
        basedir: path.resolve(monorepoRoot, 'node_modules/package'),
        rootDir: monorepoRoot,
        defaultResolver,
      })
    ).toBe('/custom/resolved')
  })

  it('serializes resolver config for Jest worker processes', () => {
    const workerRootDir = path.resolve(rootDir, 'worker-project')
    const config = {
      baseUrl: workerRootDir,
      paths: { '@/*': ['src/*'] },
    }

    setJestResolverConfig(workerRootDir, config)

    expect(
      Object.values(JSON.parse(process.env.__NEXT_JEST_RESOLVER_CONFIG || '{}'))
    ).toContainEqual(config)
  })

  it('does not enable a resolver for an implicit baseUrl without paths', () => {
    const config = createJestResolverConfig({
      baseUrl: rootDir,
      isImplicit: true,
    })

    expect(config.baseUrl).toBeUndefined()
  })

  it('does not treat empty paths as configured mappings', () => {
    const config = createJestResolverConfig({
      baseUrl: rootDir,
      isImplicit: true,
      paths: {},
    })

    expect(config.baseUrl).toBeUndefined()
  })

  it('finds a project config from a monorepo rootDir', () => {
    const monorepoRoot = path.resolve(rootDir, 'monorepo')
    const projectDir = path.resolve(monorepoRoot, 'packages/app')
    const config = { baseUrl: projectDir, paths: { '@/*': ['src/*'] } }
    setJestResolverConfig(projectDir, config)

    expect(getJestResolverConfig(monorepoRoot)).toEqual(config)
  })

  it('finds project config from basedir when rootDir is unrelated', () => {
    const projectDir = path.resolve(rootDir, 'outside-config-project')
    const unrelatedRootDir = path.resolve(rootDir, 'unrelated-root')
    const config = { baseUrl: projectDir, paths: { '@/*': ['src/*'] } }
    setJestResolverConfig(projectDir, config)

    expect(
      getJestResolverConfig(unrelatedRootDir, path.resolve(projectDir, 'src'))
    ).toEqual(config)
  })

  it('selects configs by basedir when projects share a rootDir', () => {
    const sharedRootDir = path.resolve(rootDir, 'shared-root')
    const firstProject = path.resolve(sharedRootDir, 'first')
    const secondProject = path.resolve(sharedRootDir, 'second')
    const firstConfig = {
      baseUrl: firstProject,
      paths: { '@/*': ['src/*'] },
    }
    const secondConfig = {
      baseUrl: secondProject,
      paths: { '@/*': ['src/*'] },
    }
    setJestResolverConfig(firstProject, firstConfig)
    setJestResolverConfig(secondProject, secondConfig)

    expect(
      getJestResolverConfig(sharedRootDir, path.resolve(firstProject, 'src'))
    ).toEqual(firstConfig)
    expect(
      getJestResolverConfig(sharedRootDir, path.resolve(secondProject, 'src'))
    ).toEqual(secondConfig)
  })

  it('does not leak a descendant project config to a sibling basedir', () => {
    const monorepoRoot = path.resolve(rootDir, '..', 'isolated-monorepo')
    const projectDir = path.resolve(monorepoRoot, 'project')
    const siblingDir = path.resolve(monorepoRoot, 'shared')
    setJestResolverConfig(projectDir, {
      baseUrl: projectDir,
      paths: { '@/*': ['src/*'] },
    })

    expect(
      getJestResolverConfig(monorepoRoot, path.resolve(siblingDir, 'src'))
    ).toBeUndefined()
  })

  it('normalizes registry keys according to platform case sensitivity', () => {
    const dir = path.resolve(rootDir, 'CaseProject')
    const variant =
      process.platform === 'win32'
        ? dir.toLowerCase()
        : path.join(path.dirname(dir), path.basename(dir).toLowerCase())
    const config = { baseUrl: dir, paths: { '@/*': ['src/*'] } }
    setJestResolverConfig(dir, config)

    expect(getJestResolverConfig(variant)).toEqual(
      process.platform === 'win32' ? config : undefined
    )
  })

  it('uses the default resolver for async-only custom resolvers on the sync path', () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      isImplicit: true,
      paths: { 'alias/*': ['src/alias/*'] },
      resolver: path.resolve(__dirname, 'fixtures/async-jest-resolver.js'),
    })
    const defaultResolver = jest.fn((request: string) => `/default/${request}`)

    expect(
      resolve('async-package', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/default/async-package')
  })

  it('handles a bare async custom resolver without returning a Promise on sync', async () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      isImplicit: true,
      paths: { 'alias/*': ['src/alias/*'] },
      resolver: path.resolve(__dirname, 'fixtures/bare-async-jest-resolver.js'),
    })
    const defaultResolver = jest.fn((request: string) => `/default/${request}`)

    expect(
      resolve('bare-async-package', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).toBe('/default/bare-async-package')
    await expect(
      resolveAsync('bare-async-package', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).resolves.toBe('/bare-async/resolved')
  })

  it('composes async custom resolvers on the async path', async () => {
    setJestResolverConfig(rootDir, {
      baseUrl: rootDir,
      paths: { 'alias/*': ['src/alias/*'] },
      resolver: path.resolve(__dirname, 'fixtures/async-jest-resolver.js'),
    })
    const defaultResolver = jest.fn((request: string) => {
      if (request === path.resolve(rootDir, 'src/alias/foo')) {
        return '/resolved/alias/foo'
      }
      throw new Error(`Cannot resolve ${request}`)
    })

    await expect(
      resolveAsync('alias/foo', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).resolves.toBe('/resolved/alias/foo')
    await expect(
      resolveAsync('async-package', {
        basedir: path.resolve(rootDir, 'src'),
        rootDir,
        defaultResolver,
      })
    ).resolves.toBe('/async/resolved')
  })
})
