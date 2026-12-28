/**
 * Optional `require.context` and dynamic require/import expression runtime helper.
 * Included only when bundled modules call `__turbopack_context__.f`.
 */

/// <reference path="./runtime-utils.ts" />

/**
 * How the modules of a context given by their ids are loaded.
 *
 * Must be kept in sync with the `CONTEXT_MODE_*` constants in
 * `turbopack/crates/turbopack-ecmascript/src/references/pattern_mapping.rs`.
 */
const enum ModuleContextMode {
  /** `require` the module. */
  Require = 0,
  /** `import()` the module, which is in the same chunk group. */
  Import = 1,
  /** `import()` the module through its async loader. The ids are of the loaders. */
  AsyncLoader = 2,
}

/**
 * Remove fragments and query parameters since they are never part of the context map keys
 *
 * This matches how we parse patterns at resolving time. Arguably we should only do this for
 * strings passed to `import` but the resolve does it for `import` and `require` and so we do
 * here as well.
 */
function parseRequest(request: string): string {
  // Per the URI spec fragments can contain `?` characters, so we should trim it off first
  // https://datatracker.ietf.org/doc/html/rfc3986#section-3.5
  const hashIndex = request.indexOf('#')
  if (hashIndex !== -1) {
    request = request.substring(0, hashIndex)
  }

  const queryIndex = request.indexOf('?')
  if (queryIndex !== -1) {
    request = request.substring(0, queryIndex)
  }

  return request
}

/**
 * `require.context` and require/import expression runtime.
 */
function moduleContextFactory(
  this: TurbopackBaseContext<Module>,
  ids: ModuleContextIds,
  mode: ModuleContextMode = ModuleContextMode.Require
): ModuleContext {
  const context = this
  const parentModule = this.m
  const map: ModuleContextMap = {}
  for (let i = 0; i < ids.length; i += 2) {
    const entry = ids[i + 1]
    let id: () => ModuleId
    let module: () => any
    if (typeof entry === 'function') {
      // A function is given for a module without an id to load it by: mostly a
      // request that throws an error (e.g. one that can't be resolved), and also an
      // external. As there is no id, `resolve` calls the function too, so that it
      // throws the same error.
      id = module = entry
    } else {
      id = () => entry as ModuleId
      if (mode === ModuleContextMode.Require) {
        // inlined require implementation, which gives an ignored module empty exports
        module = () =>
          entry === undefined
            ? {}
            : getOrInstantiateModuleFromParent(entry, parentModule).exports
      } else if (entry === undefined) {
        module = () => Promise.resolve({})
      } else if (mode === ModuleContextMode.Import) {
        // Like `import()`, the module is evaluated asynchronously.
        module = () =>
          Promise.resolve().then(() => esmImport.call(context, entry))
      } else {
        module = () => asyncLoader.call(context, entry)
      }
    }
    map[ids[i] as string] = { id, module }
  }

  function moduleContext(id: string): Exports {
    id = parseRequest(id)
    if (hasOwnProperty.call(map, id)) {
      return map[id].module()
    }

    const e = new Error(`Cannot find module '${id}'`)
    ;(e as any).code = 'MODULE_NOT_FOUND'
    throw e
  }

  moduleContext.keys = (): string[] => {
    return Object.keys(map)
  }

  moduleContext.resolve = (id: string): ModuleId => {
    id = parseRequest(id)
    if (hasOwnProperty.call(map, id)) {
      return map[id].id()
    }

    const e = new Error(`Cannot find module '${id}'`)
    ;(e as any).code = 'MODULE_NOT_FOUND'
    throw e
  }

  moduleContext.import = async (id: string) => {
    return await (moduleContext(id) as Promise<Exports>)
  }

  return moduleContext
}
contextPrototype.f = moduleContextFactory
