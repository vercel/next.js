import { LinkAccordion } from '../../../components/link-accordion'

/**
 * Index page for the optional catch-all presence tests. Each page checks
 * whether the param is there without reading its value.
 */
export default function OptionalCatchallPresenceIndexPage() {
  return (
    <div id="optional-catchall-presence-index">
      <LinkAccordion href="/optional-catchall-presence-in/aaa">
        in, aaa
      </LinkAccordion>
      <LinkAccordion href="/optional-catchall-presence-in">
        in, empty slug
      </LinkAccordion>
      <LinkAccordion href="/optional-catchall-presence-keys/aaa">
        keys, aaa
      </LinkAccordion>
      <LinkAccordion href="/optional-catchall-presence-keys">
        keys, empty slug
      </LinkAccordion>
      <LinkAccordion href="/optional-catchall-presence-has-own/aaa">
        hasOwn, aaa
      </LinkAccordion>
      <LinkAccordion href="/optional-catchall-presence-has-own">
        hasOwn, empty slug
      </LinkAccordion>
    </div>
  )
}
