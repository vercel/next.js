import type { Options as SWCOptions } from '@swc/core'
import Module from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'

type RequireExtensionHook = NonNullable<(typeof require.extensions)[string]>

const extensions = ['.ts', '.cts', '.mts', '.cjs', '.mjs']
const oldHooks = new Map<string, RequireExtensionHook | undefined>()

export function registerHook(swcOptions: SWCOptions) {
  // lazy require swc since it loads React before even setting NODE_ENV
  // resulting loading Development React on Production
  const { transformSync } = require('../swc') as typeof import('../swc')

  if (!oldHooks.has('.js')) {
    oldHooks.set('.js', require.extensions['.js'])
  }
  const oldJSHook = oldHooks.get('.js')!

  require.extensions['.js'] = function (mod: any, oldFilename) {
    try {
      return oldJSHook(mod, oldFilename)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_REQUIRE_ESM') {
        throw error
      }

      // calling oldJSHook throws ERR_REQUIRE_ESM, so run _compile manually
      // TODO: investigate if we can remove readFileSync
      const content = readFileSync(oldFilename, 'utf8')
      const { code } = transformSync(content, swcOptions)
      mod._compile(code, oldFilename)
    }
  }

  for (const ext of extensions) {
    if (!oldHooks.has(ext)) {
      oldHooks.set(ext, require.extensions[ext])
    }
    const oldHook = oldHooks.get(ext) ?? oldJSHook
    require.extensions[ext] = function (mod: any, oldFilename) {
      const _compile = mod._compile

      mod._compile = function (code: string, filename: string) {
        const swc = transformSync(code, swcOptions)
        return _compile.call(this, swc.code, filename)
      }

      return oldHook(mod, oldFilename)
    }
  }
}

export function deregisterHook() {
  for (const [ext, oldHook] of oldHooks) {
    if (oldHook) {
      require.extensions[ext] = oldHook
    } else {
      delete require.extensions[ext]
    }
  }
  oldHooks.clear()
}

export function requireFromString(code: string, filename: string) {
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  const paths = (Module as any)._nodeModulePaths(dirname(filename))
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  const m = new Module(filename, module.parent!) as any
  m.paths = paths
  // Without a filename, Node.js resolves relative requires against
  // process.cwd() instead of dirname(filename).
  m.filename = filename
  m._compile(code, filename)
  return m.exports
}
