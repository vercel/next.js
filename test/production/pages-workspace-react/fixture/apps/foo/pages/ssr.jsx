import { useState, version } from 'react'

export function getServerSideProps() {
  return { props: {} }
}

export default function Page() {
  const [message] = useState(`SSR with ${version}`)
  return <p id="ssr">{message}</p>
}
