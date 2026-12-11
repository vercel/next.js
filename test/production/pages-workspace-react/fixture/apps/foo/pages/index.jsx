import { useEffect, useState, version } from 'react'

export function getStaticProps() {
  return { props: { dataVersion: version } }
}

export default function Index({ dataVersion }) {
  const [hydrated, setHydrated] = useState(false)
  const [count, setCount] = useState(0)
  useEffect(() => setHydrated(true), [])
  return (
    <main>
      <p id="react">{version}</p>
      <p id="data-version">{dataVersion}</p>
      <button
        id="counter"
        disabled={!hydrated}
        onClick={() => setCount(count + 1)}
      >
        {count}
      </button>
    </main>
  )
}
