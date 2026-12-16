'use client'

import React, {
  createContext,
  useContext,
  useEffect,
  useState,
  useOptimistic,
  useSyncExternalStore,
  startTransition,
} from 'react'

const OfflineContext = createContext<boolean>(false)

// Module-level reference to the optimistic setter. Assigned inside the
// provider component on every render. Called by the offline module
// (via dispatchOfflineChange) to update the React tree.
let setOptimistic: ((value: boolean) => void) | null = null
let setCanonical: ((value: boolean) => void) | null = null

/**
 * Called by the offline module when the offline state changes.
 * Dispatches into React via startTransition + useOptimistic.
 */
export function dispatchOfflineChange(isOffline: boolean): void {
  const canonical = setCanonical
  const optimistic = setOptimistic
  if (canonical === null || optimistic === null) {
    return
  }
  startTransition(() => {
    canonical(isOffline)
    optimistic(isOffline)
  })
}

export function OfflineProvider({ children }: { children: React.ReactNode }) {
  const [canonicalOffline, setCanonicalOffline] = useState(false)
  const [isOffline, setOptimisticOffline] = useOptimistic(canonicalOffline)

  setOptimistic = setOptimisticOffline
  setCanonical = setCanonicalOffline

  return (
    <OfflineContext.Provider value={isOffline}>
      {children}
    </OfflineContext.Provider>
  )
}

export type UseOfflineOptions = {
  /** Optional delay (ms) while the document is visible before returning `true`. */
  delayMs?: number
}

function subscribeVisibility(callback: () => void) {
  document.addEventListener('visibilitychange', callback)
  return () => document.removeEventListener('visibilitychange', callback)
}

function getVisibilitySnapshot() {
  return document.visibilityState === 'visible'
}

function getVisibilityServerSnapshot() {
  return true
}

/**
 * Returns whether the app is currently offline.
 * Returns `false` during SSR and hydration.
 */
export function useOffline(options?: UseOfflineOptions): boolean {
  const isOffline = useContext(OfflineContext)
  const delayMs = options?.delayMs ?? 0
  const isVisible = useSyncExternalStore(
    subscribeVisibility,
    getVisibilitySnapshot,
    getVisibilityServerSnapshot
  )
  const [delayedOffline, setDelayedOffline] = useState(false)

  useEffect(() => {
    if (delayMs <= 0) {
      return
    }

    if (isOffline && isVisible) {
      const timerId = setTimeout(() => {
        setDelayedOffline(true)
      }, delayMs)
      return () => {
        clearTimeout(timerId)
        setDelayedOffline(false)
      }
    }

    setDelayedOffline(false)
  }, [isOffline, isVisible, delayMs])

  return delayMs > 0 ? delayedOffline : isOffline
}
