import { LinkAccordion } from '../../../../components/link-accordion'

/**
 * Navigation reuse: a link to the current URL. The navigation fetches the
 * page and the head again (see isSamePageNavigation in app-router-state.ts),
 * and keeps this layout.
 */
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <p id="same-url-layout">Same URL layout</p>
      <LinkAccordion href="/navigation-reuse/same-url">same URL</LinkAccordion>
      {children}
    </>
  )
}
