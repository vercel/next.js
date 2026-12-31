'use client'

import { valid } from './worker'

export default function Page() {
  return <button onClick={() => valid()}>call</button>
}
