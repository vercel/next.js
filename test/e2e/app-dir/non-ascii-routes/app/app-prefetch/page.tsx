import { LinkAccordion } from '../../components/link-accordion'

export default function Page() {
  return (
    <ul>
      <li>
        <LinkAccordion href="/приложение">static</LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/app-ssg/привет">prerendered</LinkAccordion>
      </li>
    </ul>
  )
}
