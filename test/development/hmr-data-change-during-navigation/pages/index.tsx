import Link from 'next/link'
import { useRouter } from 'next/router'
import { data } from '../lib/a-data'

export function getServerSideProps() {
  return { props: { data } }
}

export default function Home({ data }: { data: string }) {
  const router = useRouter()
  return (
    <main>
      <p id="a-data">{data}</p>
      <Link id="to-p" href="/p">
        go to /p
      </Link>
      <Link id="to-b" href="/b">
        go to /b
      </Link>
      <button
        id="cancel-via-abort"
        onClick={() => {
          const abort = (url: string) => {
            if (url === '/b?aborted=1') {
              router.events.off('routeChangeStart', abort)
              throw new Error('Abort navigation')
            }
          }
          router.events.on('routeChangeStart', abort)
          router.push('/b?aborted=1').catch(() => {})
        }}
      >
        cancel
      </button>
      <button
        id="shallow"
        onClick={() => router.replace('/?tab=1', undefined, { shallow: true })}
      >
        shallow
      </button>
      <button
        id="to-p-shallow"
        onClick={() => router.push('/p', undefined, { shallow: true })}
      >
        shallow to /p
      </button>
      <button id="to-api-204" onClick={() => router.push('/api/no-content')}>
        api 204
      </button>
    </main>
  )
}
