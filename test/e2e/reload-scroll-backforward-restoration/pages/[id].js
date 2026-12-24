import { useState, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'

const Page = ({ id }) => {
  const router = useRouter()
  const [listening, setListening] = useState(false)
  const [completedUrl, setCompletedUrl] = useState(null)
  useEffect(() => {
    const onComplete = (url) => setCompletedUrl(url)
    router.events.on('routeChangeComplete', onComplete)
    setListening(true)
    return () => router.events.off('routeChangeComplete', onComplete)
  }, [router.events])

  return (
    <>
      <div
        style={{
          width: 10000,
          height: 10000,
          background: 'blue',
        }}
      />
      <p
        data-router-ready={router.isReady && listening}
        data-completed-url={completedUrl}
      >
        {completedUrl ? 'routeChangeComplete' : 'loading'}
      </p>
      <Link
        href={`/${id + 1}`}
        id="link"
        style={{
          marginLeft: 5000,
          width: 95000,
          display: 'block',
        }}
      >
        next page
      </Link>
      <div id="end-el">hello, world</div>
    </>
  )
}

export default Page

export const getServerSideProps = (context) => {
  const { id = 0 } = context.query
  return {
    props: {
      id,
    },
  }
}
