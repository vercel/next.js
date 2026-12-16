import { createToken } from 'external-random'
import { runCallback } from 'external-time'

export default function Page() {
  return <p>{runCallback(() => createToken())}</p>
}
