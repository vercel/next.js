import { runCallback } from 'external-time'

export default function Page() {
  return <p>{runCallback(() => new Date().toISOString())}</p>
}
