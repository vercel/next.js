import { Suspense as Boundary } from 'react'
import { Item as Card } from '@ui/cards'
import { getHeading } from '@ui/data'

export default async function Page() {
  const card = <Card />
  return (
    <Boundary fallback="item">
      {await getHeading()}
      {card}
    </Boundary>
  )
}
