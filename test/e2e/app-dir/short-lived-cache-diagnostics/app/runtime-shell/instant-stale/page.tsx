import { shortStale } from '../../cache'
export const instant = true
async function Content() {
  return <p id="short-stale-content">{await shortStale()}</p>
}
export default function Page() {
  return <Content />
}
