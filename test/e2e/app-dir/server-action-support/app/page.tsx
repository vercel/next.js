import Link from 'next/link'

// This route has no Server Actions.
export default function Page() {
  return (
    <>
      <h1 id="home">home</h1>
      {['prop', 'imported', 'loading', 'lazy', 'returned', 'reference'].map(
        (name) => (
          <Link key={name} id={`to-${name}`} href={`/${name}`}>
            {name}
          </Link>
        )
      )}
    </>
  )
}
