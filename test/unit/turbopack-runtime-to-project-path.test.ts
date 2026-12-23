import path from 'path'

const modulePath = require.resolve(
  '../../turbopack/crates/turbopack-ecmascript-runtime/js/src/shared-node/node-externals-utils.ts'
)

type ToProjectPath = (request: unknown, root: string) => unknown

// `node-externals-utils.ts` is part of the Node.js runtime and expects these
// globals, which the runtime defines before it.
function loadToProjectPath(): ToProjectPath {
  jest.resetModules()
  const globals = globalThis as Record<string, unknown>
  function Context() {}
  globals.Context = Context
  // The runtime is one directory deeper than the root (`ABSOLUTE_ROOT`), so
  // the root is the directory of `node-externals-utils.ts`.
  globals.RUNTIME_PUBLIC_PATH = 'runtime.js'
  globals.RELATIVE_ROOT_PATH = '.'
  try {
    require(modulePath)
    return (Context.prototype as { p: ToProjectPath }).p
  } finally {
    delete globals.Context
    delete globals.RUNTIME_PUBLIC_PATH
    delete globals.RELATIVE_ROOT_PATH
  }
}

describe('turbopack runtime toProjectPath', () => {
  const absoluteRoot = path.dirname(modulePath)
  const toProjectPath = loadToProjectPath()

  it('returns requests that are not absolute paths unchanged', () => {
    expect(toProjectPath('./a.js', 'apps/web')).toBe('./a.js')
    expect(toProjectPath('a.js', '')).toBe('a.js')
    expect(toProjectPath('/ROOT/a.js', '')).toBe('/ROOT/a.js')
    expect(toProjectPath(42, '')).toBe(42)
  })

  it('maps requests in the root, keeping their segments', () => {
    expect(toProjectPath(absoluteRoot, '')).toBe('/ROOT/')
    expect(toProjectPath(absoluteRoot + '/', '')).toBe('/ROOT/')
    expect(toProjectPath(path.join(absoluteRoot, 'a.js'), '')).toBe(
      '/ROOT/a.js'
    )
    expect(toProjectPath(absoluteRoot + '/lib/../a.js', '')).toBe(
      '/ROOT/lib/../a.js'
    )
    expect(toProjectPath(absoluteRoot + '/./a.js', 'apps/web')).toBe(
      '/ROOT/apps/web/./a.js'
    )
    expect(toProjectPath(absoluteRoot + '//a.js', 'apps/web')).toBe(
      '/ROOT/apps/web//a.js'
    )
  })

  describe('when the root is a directory in the filesystem', () => {
    // `absoluteRoot` is `/ROOT/apps/web`, so the filesystem root is two
    // directories up.
    const fsRoot = path.resolve(absoluteRoot, '../..')

    it('maps requests outside of the root', () => {
      expect(
        toProjectPath(path.join(fsRoot, 'packages/pkg/a.js'), 'apps/web')
      ).toBe('/ROOT/packages/pkg/a.js')
    })

    it('keeps the segments of requests outside of the root', () => {
      expect(
        toProjectPath(fsRoot + '/packages/pkg/lib/../a.js', 'apps/web')
      ).toBe('/ROOT/packages/pkg/lib/../a.js')
      expect(toProjectPath(fsRoot + '/packages/pkg/./a.js', 'apps/web')).toBe(
        '/ROOT/packages/pkg/./a.js'
      )
      expect(toProjectPath(fsRoot + '/packages/pkg//a.js', 'apps/web')).toBe(
        '/ROOT/packages/pkg//a.js'
      )
    })

    it('maps the root itself', () => {
      expect(toProjectPath(absoluteRoot, 'apps/web')).toBe('/ROOT/apps/web')
      expect(toProjectPath(absoluteRoot + '/', 'apps/web')).toBe(
        '/ROOT/apps/web/'
      )
    })

    it('returns requests outside of the filesystem unchanged', () => {
      const outside = path.join(path.dirname(fsRoot), 'other/a.js')
      expect(toProjectPath(outside, 'apps/web')).toBe(outside)
    })
  })

  it('returns requests outside of the root unchanged when it is the root of the filesystem', () => {
    const outside = path.join(path.dirname(absoluteRoot), 'a.js')
    expect(toProjectPath(outside, '')).toBe(outside)
  })
})
