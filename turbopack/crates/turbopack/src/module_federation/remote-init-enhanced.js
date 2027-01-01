export function requireEagerProvider(wrapper, key) {
  // The generated wrapper exports the factory only once it has evaluated.
  // An async wrapper returns the runtime's promise instead of that factory.
  if (typeof wrapper.default === 'function') return wrapper.default

  // Do not await the module, but handle any eventual evaluation rejection.
  void Promise.resolve(wrapper).catch(() => {})
  throw new Error(
    `Module Federation shared provider '${key}' requires asynchronous module evaluation and cannot be eager. Set eager: false for this share.`
  )
}

// Imported by each generated remote initialization module. The call site
// supplies the runtime import so its literal request stays visible to Turbopack.
export function createRemoteLoader({
  candidates,
  manifestEntry,
  remoteName,
  shareScope,
  loadRuntime,
}) {
  async function getRuntime() {
    if (typeof window === 'undefined' && typeof importScripts === 'undefined') {
      const transport = manifestEntry ? 'Manifest' : 'External script'
      throw new Error(
        `${transport} loading is only supported in browser client code: ${manifestEntry ?? candidates[0]?.[2]}`
      )
    }
    return loadRuntime()
  }

  async function initializeAll() {
    const { instance } = await getRuntime()
    await Promise.all(instance.initializeSharing(shareScope))
    return { containers: [], failures: [] }
  }

  async function get(request, fullRequest) {
    let runtime
    try {
      runtime = await getRuntime()
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      throw new Error(
        `Failed to load federated module ${fullRequest}: ${detail}`,
        {
          cause,
        }
      )
    }
    const expose = request === '.' ? '' : '/' + request.replace(/^\.\//, '')
    if (manifestEntry) {
      try {
        const namespace = await runtime.instance.loadRemote(remoteName + expose)
        if (namespace == null) {
          throw new Error(
            `Remote ${remoteName} returned no module for ${request}`
          )
        }
        // The SDK already invoked the factory for a manifest remote.
        return () => namespace
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause)
        throw new Error(
          `Failed to load federated module ${fullRequest} via manifest ${manifestEntry}: ${detail}`,
          { cause }
        )
      }
    }

    const failures = []
    const earlierGlobals = new Set()
    for (const [
      index,
      [name, entryGlobalName, entry],
    ] of candidates.entries()) {
      const sharesEarlierGlobal = earlierGlobals.has(entryGlobalName)
      earlierGlobals.add(entryGlobalName)
      try {
        // Select the factory here; execute it outside the fallback loop.
        return await runtime.getScriptFactory(
          name,
          entry,
          entryGlobalName,
          shareScope,
          index !== 0,
          sharesEarlierGlobal,
          name + expose
        )
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause)
        failures.push(
          new Error(`${entry} (${entryGlobalName}): ${detail}`, { cause })
        )
      }
    }
    const details = failures.map((failure) => failure.message).join('; ')
    throw new Error(
      `Failed to load federated module ${fullRequest}: ${details}`,
      {
        cause: failures,
      }
    )
  }

  return { get, initializeAll }
}
