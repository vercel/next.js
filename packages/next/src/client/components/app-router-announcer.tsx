import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  CacheNode,
  FlightRouterState,
} from '../../shared/lib/app-router-types'
import type { RouteTree } from './segment-cache/cache'

const ANNOUNCER_TYPE = 'next-route-announcer'
const ANNOUNCER_ID = '__next-route-announcer__'

function getAnnouncerNode() {
  const existingAnnouncer = document.getElementsByName(ANNOUNCER_TYPE)[0]
  if (existingAnnouncer?.shadowRoot?.childNodes[0]) {
    return existingAnnouncer.shadowRoot.childNodes[0] as HTMLElement
  } else {
    const container = document.createElement(ANNOUNCER_TYPE)
    container.style.cssText = 'position:absolute'
    const announcer = document.createElement('div')
    announcer.ariaLive = 'assertive'
    announcer.id = ANNOUNCER_ID
    announcer.role = 'alert'
    announcer.style.cssText =
      'position:absolute;border:0;height:1px;margin:-1px;padding:0;width:1px;clip:rect(0 0 0 0);overflow:hidden;white-space:nowrap;word-wrap:normal'

    // Use shadow DOM here to avoid any potential CSS bleed
    const shadow = container.attachShadow({ mode: 'open' })
    shadow.appendChild(announcer)
    document.body.appendChild(container)
    return announcer
  }
}

/**
 * Tracks which head (metadata) data has committed to the document. The App
 * Router's head reports a commit through `MetadataCommitContext` once the
 * metadata Suspense boundary of that head data has been revealed, so its
 * `<title>` is in the document. The head data object identifies the commit, not
 * the head's React key, since a mounted head can switch from prefetched to
 * full data.
 */
export type MetadataCommitTracker = {
  lastCommittedHead: RouteTree<CacheNode> | null
  listener: ((head: RouteTree<CacheNode>) => void) | null
}

export function createMetadataCommitTracker(): MetadataCommitTracker {
  return { lastCommittedHead: null, listener: null }
}

export function reportMetadataCommit(
  tracker: MetadataCommitTracker,
  head: RouteTree<CacheNode>
) {
  tracker.lastCommittedHead = head
  tracker.listener?.(head)
}

function getCurrentText(): string {
  if (document.title) {
    return document.title
  }
  const pageHeader = document.querySelector('h1')
  // HistoryUpdater commits the new URL in an insertion effect.
  return (
    pageHeader?.innerText || pageHeader?.textContent || window.location.pathname
  )
}

export function AppRouterAnnouncer({
  tree,
  head,
  metadataCommits,
}: {
  tree: FlightRouterState
  head: RouteTree<CacheNode>
  metadataCommits: MetadataCommitTracker
}) {
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null)

  useEffect(() => {
    const announcer = getAnnouncerNode()
    setPortalNode(announcer)
    return () => {
      const container = document.getElementsByTagName(ANNOUNCER_TYPE)[0]
      if (container?.isConnected) {
        document.body.removeChild(container)
      }
    }
  }, [])

  const [routeAnnouncement, setRouteAnnouncement] = useState('')
  const previousText = useRef<string | undefined>(undefined)
  // The tree of the initial load, which is never announced because screen
  // readers announce the initial page themselves.
  const initialTree = useRef<FlightRouterState | undefined>(undefined)
  // The last tree whose title was evaluated, so new head data for the same
  // tree (e.g. streamed after a navigation) doesn't announce again.
  const evaluatedTree = useRef<FlightRouterState | undefined>(undefined)

  useEffect(() => {
    if (initialTree.current === undefined) {
      initialTree.current = tree
    }
    if (evaluatedTree.current === tree) {
      return
    }

    function announce() {
      evaluatedTree.current = tree
      const currentText = getCurrentText()

      if (
        tree !== initialTree.current &&
        previousText.current !== currentText
      ) {
        setRouteAnnouncement(currentText)
      }
      previousText.current = currentText
    }

    // The route's metadata renders in its own Suspense boundary, so its
    // `<title>` can commit after the new tree. Read the title only once the
    // metadata of the current head data has committed. It may already have,
    // e.g. when its effect ran earlier in this commit or the head is reused.
    const hasHeadData = head.data.rsc !== null || head.data.prefetchRsc !== null
    if (!hasHeadData || metadataCommits.lastCommittedHead === head) {
      announce()
      return
    }

    // Otherwise wait for it. A newer navigation replaces this listener in the
    // cleanup below, so a superseded head never announces.
    const listener = (committedHead: RouteTree<CacheNode>) => {
      if (committedHead === head) {
        metadataCommits.listener = null
        announce()
      }
    }
    metadataCommits.listener = listener
    return () => {
      if (metadataCommits.listener === listener) {
        metadataCommits.listener = null
      }
    }
  }, [tree, head, metadataCommits])

  return portalNode ? createPortal(routeAnnouncement, portalNode) : null
}
