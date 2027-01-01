/// <reference path="./runtime-backend-dom.ts" />

// This source is only emitted for browser runtimes that support federation.
function markExternalScriptLoaded(resolver: ChunkResolver) {
  resolver.stopExternalLoad?.()
  resolver.loaded = true
  resolver.load?.resolve?.()
}

// eslint-disable-next-line no-unused-vars -- Called by the concatenated DOM runtime.
function rejectExternalScriptLoad(resolver: ChunkResolver, error?: Error) {
  resolver.stopExternalLoad?.()
  resolver.load?.reject?.(error)
}

/** External scripts may be declared with an equivalent absolute or relative URL. */
function findExternalScripts(url: string): HTMLScriptElement[] {
  const requested = new URL(url, document.baseURI).href
  // Unlike ordinary chunk tags, the page can insert an external script in
  // either the head or body (for example through a script component).
  const scripts = document.scripts
  const result: HTMLScriptElement[] = []
  for (let i = 0; i < scripts.length; i++) {
    const script = scripts[i]
    const src = script.getAttribute('src')
    if (src !== null && matchesChunkUrl(script.src, requested, requested)) {
      result.push(script)
    }
  }
  return result
}

// eslint-disable-next-line no-unused-vars -- Called by the concatenated DOM runtime.
function startExternalScriptLoad(
  chunkUrl: ChunkUrl,
  resolver: ChunkResolver,
  reject: (error: Error) => void
) {
  if (typeof importScripts === 'function') {
    importChunkInWorker(chunkUrl)
    markExternalScriptLoaded(resolver)
    return
  }
  if (typeof document === 'undefined') {
    throw new Error('chunk loading is not supported in module workers')
  }
  const scripts = findExternalScripts(chunkUrl)
  // Never remove a page-owned script just to determine whether it executed.
  const owned = scripts.length === 0 ? document.createElement('script') : null
  if (owned) {
    owned.crossOrigin = CROSS_ORIGIN
    owned.src = chunkUrl
    scripts.push(owned)
  }

  const listeners = new AbortController()
  let remaining = scripts.length
  const fail = (error: Error) => {
    owned?.remove()
    reject(error)
  }
  const timeout = setTimeout(() => {
    // An existing tag can have completed before we observed it. Without a
    // load event (or registration), we can't assume that it ran successfully.
    fail(new Error(`Timed out waiting for external script ${chunkUrl}`))
  }, 30_000)
  resolver.stopExternalLoad = () => {
    resolver.stopExternalLoad = undefined
    clearTimeout(timeout)
    listeners.abort()
  }
  const options = { once: true, signal: listeners.signal }
  const onLoad = () => markExternalScriptLoaded(resolver)
  const onError = () => {
    if (--remaining === 0) {
      fail(new Error(`Failed to load external script ${chunkUrl}`))
    }
  }
  for (const script of scripts) {
    script.addEventListener('load', onLoad, options)
    script.addEventListener('error', onError, options)
  }
  if (owned) {
    try {
      // Append to the head for webpack compatibility.
      document.head.appendChild(owned)
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  }
}
