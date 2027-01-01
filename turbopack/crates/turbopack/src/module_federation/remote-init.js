// Each generated remote init imports this helper. The callbacks keep provider
// imports and the Turbopack script-loading intrinsic in the generated module.
const hasOwnProperty = Object.prototype.hasOwnProperty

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

export function createRemoteLoader(
  federation,
  shareScope,
  remoteKey,
  candidates,
  loadScript,
  registerProviders
) {
  const scope = (federation.shareScopes[shareScope] ||= Object.create(null))
  const initScope = (federation.initScopes[shareScope] ||= [])
  const initializations = federation.remoteInitializations
  registerProviders(scope)

  function getContainer(globalName) {
    return hasOwnProperty.call(globalThis, globalName)
      ? globalThis[globalName]
      : undefined
  }

  function initializeCandidate(index) {
    const [globalName, url] = candidates[index]
    const cacheKey = `${remoteKey}:${index}`
    let promise = initializations[cacheKey]
    if (!promise) {
      promise = (async () => {
        let container = getContainer(globalName)
        if (container === undefined) {
          await loadScript(url)
          container = getContainer(globalName)
        }
        // Script loading can succeed without registering this container (for
        // example if the URL serves a different container or an empty script).
        if (container === undefined) {
          throw new Error(
            `Container global ${globalName} is missing after loading ${url}`
          )
        }
        await container.init(scope, initScope)
        return container
      })()
      initializations[cacheKey] = promise
      void promise.catch(() => {
        if (initializations[cacheKey] === promise) {
          delete initializations[cacheKey]
        }
      })
    }
    return promise
  }

  async function initializeAll() {
    const containers = []
    const failures = []
    for (let index = 0; index < candidates.length; index++) {
      try {
        containers.push(await initializeCandidate(index))
      } catch (error) {
        failures.push(error)
      }
    }
    return { containers, failures }
  }

  async function get(request, fullRequest) {
    const failures = []
    for (let index = 0; index < candidates.length; index++) {
      const [globalName, url] = candidates[index]
      try {
        const container = await initializeCandidate(index)
        const factory = await container.get(request, initScope)
        if (typeof factory !== 'function') {
          throw new Error(
            `Container ${globalName} returned no factory for ${request}`
          )
        }
        return factory
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause)
        failures.push(new Error(`${url} (${globalName}): ${detail}`, { cause }))
      }
    }
    const details = failures.map((failure) => failure.message).join('; ')
    throw new Error(
      `Failed to load federated module ${fullRequest}: ${details}`,
      { cause: failures }
    )
  }

  return { get, initializeAll }
}
