'use client'

import { routeName } from 'route-sdk'

export default function Page() {
  return <p id="route-name">{routeName('/products')}</p>
}
