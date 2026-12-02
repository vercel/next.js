import { LinkAccordion } from '../../../components/link-accordion'

/**
 * Index page for the root params vary tests, under the same root layout as
 * the pages it links to, so navigating to them is a client navigation.
 *
 * The [rootParam] layout and page read rootParam via the next/root-params
 * API, so /aaa and /bbb each need their own prefetch.
 */
export default function RootParamsLinksPage() {
  return (
    <ul id="root-params-links">
      <li>
        <LinkAccordion href="/aaa">Root Param: aaa</LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/bbb">Root Param: bbb</LinkAccordion>
      </li>
    </ul>
  )
}
