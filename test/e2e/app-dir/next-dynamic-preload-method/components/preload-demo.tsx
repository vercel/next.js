'use client'

import { useEffect, useState } from 'react'
import dynamic from 'next/dynamic'

declare global {
  interface Window {
    __loadCount?: number
    __failCount?: number
    __sawFallback?: boolean
  }
  var __ssrFalseLoadedOnServer: boolean | undefined
}

const LoadMe = dynamic(
  () => {
    if (typeof window !== 'undefined') {
      window.__loadCount = (window.__loadCount ?? 0) + 1
    }
    return import('./load-me')
  },
  { loading: () => <p id="fallback">loading</p> }
)

// The failing loaders use `ssr: false`, because the Pages Router loads every
// SSR-enabled dynamic module before rendering on the server.
const Failing = dynamic(
  () => {
    window.__failCount = (window.__failCount ?? 0) + 1
    return Promise.reject(new Error('boom'))
  },
  { ssr: false }
)

const ThrowsSync = dynamic(
  () => {
    throw new Error('sync boom')
  },
  { ssr: false }
)

const SsrFalseMe = dynamic(
  () => {
    if (typeof window === 'undefined') {
      globalThis.__ssrFalseLoadedOnServer = true
    }
    return import('./ssr-false-me')
  },
  { ssr: false }
)

// Rendered without preloading, so it goes through the regular lazy path.
const Counter = dynamic(() => import('./counter'))

export function PreloadDemo() {
  // Only the server-rendered HTML is asserted on, so the client keeps the
  // server text (`suppressHydrationWarning`).
  let ssrFalseLoadedOnServer = 'client'
  if (typeof window === 'undefined') {
    // `ssr: false` modules must never be loaded on the server, even when
    // `preload()` is called there.
    SsrFalseMe.preload().catch(() => {})
    ssrFalseLoadedOnServer = String(!!globalThis.__ssrFalseLoadedOnServer)
  }

  const [preloadResult, setPreloadResult] = useState<string | null>(null)
  const [mounted, setMounted] = useState(false)
  const [errors, setErrors] = useState<string | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [ssrFalseMounted, setSsrFalseMounted] = useState(false)
  const [ssrFalsePreloaded, setSsrFalsePreloaded] = useState(false)
  const [showCounter, setShowCounter] = useState(false)
  const [renders, setRenders] = useState(0)

  useEffect(() => {
    window.__sawFallback = false
    const observer = new MutationObserver(() => {
      if (document.getElementById('fallback')) {
        window.__sawFallback = true
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])

  return (
    <>
      <p id="preload-type">{typeof LoadMe.preload}</p>
      <p id="ssr-false-loaded-on-server" suppressHydrationWarning>
        {ssrFalseLoadedOnServer}
      </p>
      <button
        id="preload"
        onClick={async () => {
          // Concurrent calls share a single load.
          const [result] = await Promise.all([
            LoadMe.preload(),
            LoadMe.preload(),
          ])
          setPreloadResult(String(result))
        }}
      >
        preload
      </button>
      <button id="mount" onClick={() => setMounted(true)}>
        mount
      </button>
      <button
        id="preload-failing"
        onClick={async () => {
          // Repeated calls share the failed load.
          const results = await Promise.allSettled([
            Failing.preload(),
            Failing.preload(),
          ])
          setErrors(
            results
              .map((r) => (r.status === 'rejected' ? r.reason.message : 'ok'))
              .join(',')
          )
        }}
      >
        preload failing
      </button>
      <button
        id="preload-throws-sync"
        onClick={() => {
          // A loader that throws synchronously still rejects the promise.
          let promise: Promise<void>
          try {
            promise = ThrowsSync.preload()
          } catch {
            setSyncError('threw synchronously')
            return
          }
          promise.catch((err: Error) => setSyncError(err.message))
        }}
      >
        preload throws sync
      </button>
      <button
        id="preload-ssr-false"
        onClick={async () => {
          await SsrFalseMe.preload()
          setSsrFalsePreloaded(true)
        }}
      >
        preload ssr false
      </button>
      <button id="mount-ssr-false" onClick={() => setSsrFalseMounted(true)}>
        mount ssr false
      </button>
      <button id="show-counter" onClick={() => setShowCounter(true)}>
        show counter
      </button>
      <button id="rerender" onClick={() => setRenders((r) => r + 1)}>
        rerender {renders}
      </button>
      {preloadResult !== null ? <p id="preloaded">{preloadResult}</p> : null}
      {errors ? <p id="error">{errors}</p> : null}
      {syncError ? <p id="sync-error">{syncError}</p> : null}
      {ssrFalsePreloaded ? (
        <p id="ssr-false-preloaded">ssr false preloaded</p>
      ) : null}
      {mounted ? <LoadMe /> : null}
      {ssrFalseMounted ? <SsrFalseMe /> : null}
      {showCounter ? <Counter /> : null}
    </>
  )
}
