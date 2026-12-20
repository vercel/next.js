import { getWorkerResult } from './cached'

export default async function Page() {
  return <p id="result">{await getWorkerResult()}</p>
}
