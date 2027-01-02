'use client'

import {
  Suspense,
  use,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'

type MetadataPromise = Promise<ReactNode>

const subscribeToNothing = () => () => {}
const getClientSnapshot = () => false
const getServerSnapshot = () => true

/**
 * Renders the metadata tags once they have streamed in.
 *
 * In a document, they are in a Suspense boundary, so that the server can flush
 * the shell before the metadata resolves.
 *
 * In a client navigation, they are not. React holds back the reveal of streamed
 * content for 300ms after any Suspense boundary on the page has shown or hidden
 * its fallback. A metadata boundary counts too, although nothing in it is
 * visible, so it would delay the content of the page.
 */
export function StreamedMetadata({ metadata }: { metadata: MetadataPromise }) {
  // True on the server and while hydrating.
  const isDocumentRender = useSyncExternalStore(
    subscribeToNothing,
    getClientSnapshot,
    getServerSnapshot
  )
  // Keep the structure that the component mounted with. Switching after
  // hydration would remove the tags and insert them again.
  const [isInDocument] = useState(isDocumentRender)

  // Keep the element stable, so that the update after hydration does not reach
  // a boundary that the server is still streaming.
  return useMemo(
    () =>
      isInDocument ? (
        <Suspense name="Next.Metadata">
          <ResolvedMetadata metadata={metadata} />
        </Suspense>
      ) : (
        <NavigationMetadata metadata={metadata} />
      ),
    [isInDocument, metadata]
  )
}

function ResolvedMetadata({ metadata }: { metadata: MetadataPromise }) {
  return use(metadata)
}

function NavigationMetadata({ metadata }: { metadata: MetadataPromise }) {
  const [settled, setSettled] = useState<MetadataPromise | null>(null)

  useEffect(() => {
    let isCurrent = true
    const onSettled = () => {
      if (isCurrent) {
        // Not a transition: it would wait for any async action in progress.
        setSettled(metadata)
      }
    }
    // A rejection is rethrown by `use` below.
    metadata.then(onSettled, onSettled)
    return () => {
      isCurrent = false
    }
  }, [metadata])

  // Metadata that is already here commits together with the navigation. Until
  // new metadata arrives, the previous tags stay.
  const current = isSettled(metadata) ? metadata : settled
  return current === null ? null : use(current)
}

function isSettled(promise: MetadataPromise): boolean {
  // React sets `status` on the promises that it decodes from an RSC payload. A
  // row that was received but not parsed yet is parsed when `then` is called.
  promise.then(noop, noop)
  const { status } = promise as MetadataPromise & { status?: string }
  return status === 'fulfilled' || status === 'rejected'
}

function noop() {}
