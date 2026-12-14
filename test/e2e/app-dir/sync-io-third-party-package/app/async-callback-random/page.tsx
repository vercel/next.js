import { createToken } from 'external-random'
import { runAsyncCallback } from 'external-time'

export default async function Page() {
  return <p>{await runAsyncCallback(() => createToken())}</p>
}
