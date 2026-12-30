import dynamic from 'next/dynamic'
import { useEffect, useState } from 'react'

const RemoteComponent = dynamic(
  // @ts-expect-error -- provided by Module Federation at runtime
  () => import('catalog/component'),
  { ssr: false }
)
const FederatedWrapper = dynamic(() => import('../app/federated-wrapper'), {
  ssr: false,
})

export default function Page() {
  const [message, setMessage] = useState('loading')
  useEffect(() => {
    // @ts-expect-error -- provided by Module Federation at runtime
    import('catalog/message').then(({ message }) => setMessage(message))
  }, [])
  return (
    <>
      <RemoteComponent />
      <FederatedWrapper />
      <p id="pages-federated-effect">{message}</p>
    </>
  )
}
