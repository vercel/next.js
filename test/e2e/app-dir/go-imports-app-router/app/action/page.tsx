'use client'

import { useActionState } from 'react'
import { greet } from './actions'

export default function Page() {
  const [greeting, action] = useActionState(greet, '')
  return (
    <form action={action}>
      <input name="name" defaultValue="Andrew" />
      <button id="submit">Greet</button>
      <p id="greeting">{greeting}</p>
    </form>
  )
}
