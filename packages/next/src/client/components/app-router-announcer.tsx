import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { FlightRouterState } from '../../shared/lib/app-router-types'

const ANNOUNCER_TYPE = 'next-route-announcer'

function getAnnouncerNode() {
  const existing = document.getElementsByName(ANNOUNCER_TYPE)[0]?.shadowRoot
    ?.childNodes[0] as HTMLElement | undefined
  if (existing) {
    return existing
  }

  const container = document.createElement(ANNOUNCER_TYPE)
  container.style.cssText = 'position:absolute'
  const announcer = document.createElement('div')
  announcer.ariaLive = 'assertive'
  announcer.id = '__next-route-announcer__'
  announcer.role = 'alert'
  announcer.style.cssText =
    'position:absolute;border:0;height:1px;margin:-1px;padding:0;width:1px;clip:rect(0 0 0 0);overflow:hidden;white-space:nowrap;word-wrap:normal'

  // Use shadow DOM here to avoid any potential CSS bleed
  container.attachShadow({ mode: 'open' }).appendChild(announcer)
  document.body.appendChild(container)
  return announcer
}

export function AppRouterAnnouncer({ tree }: { tree: FlightRouterState }) {
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null)
  const [routeAnnouncement, setRouteAnnouncement] = useState('')
  const previousText = useRef<string | undefined>(undefined)

  useEffect(() => {
    setPortalNode(getAnnouncerNode())
    return () => {
      document.getElementsByTagName(ANNOUNCER_TYPE)[0]?.remove()
    }
  }, [])

  useEffect(() => {
    const h1 = !document.title && document.querySelector('h1')
    // HistoryUpdater commits the new URL in an insertion effect.
    const currentText =
      document.title ||
      (h1 && (h1.innerText || h1.textContent)) ||
      location.pathname

    // Skip the first load because screen readers announce it automatically.
    if (
      previousText.current !== undefined &&
      previousText.current !== currentText
    ) {
      setRouteAnnouncement(currentText)
    }
    previousText.current = currentText
  }, [tree])

  // Browser translation can replace or reparent the text node. Key the span so
  // React replaces the element instead of reconciling the translated children.
  return portalNode && routeAnnouncement
    ? createPortal(
        <span key={routeAnnouncement}>{routeAnnouncement}</span>,
        portalNode
      )
    : null
}
