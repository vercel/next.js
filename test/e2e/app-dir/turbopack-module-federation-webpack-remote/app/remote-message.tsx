'use client'

import dynamic from 'next/dynamic'
import { useEffect, useState } from 'react'

const RemoteComponent = dynamic(
  // @ts-expect-error -- provided by Module Federation at runtime
  () => import('catalog/component'),
  { ssr: false, loading: () => <p>loading remote component</p> }
)

const FederatedWrapper = dynamic(() => import('./federated-wrapper'), {
  ssr: false,
})

export function RemoteMessage() {
  const [message, setMessage] = useState('loading')
  const [aliasedProvider, setAliasedProvider] = useState('loading')
  const [workerMessage, setWorkerMessage] = useState('loading')
  const [scriptCount, setScriptCount] = useState('loading')
  const [remoteExports, setRemoteExports] = useState('loading')
  const [sharedCommonJs, setSharedCommonJs] = useState('loading')

  useEffect(() => {
    const remoteEntry = `${process.env.NEXT_PUBLIC_MF_REMOTE_ORIGIN}/browser/remoteEntry`
    // Insert the remote entry first. Federation should attach to this in-flight script rather
    // than adding a duplicate tag.
    if (
      !Array.from(document.scripts).some((script) => script.src === remoteEntry)
    ) {
      const script = document.createElement('script')
      script.src = remoteEntry
      document.head.appendChild(script)
    }
    // @ts-expect-error -- provided by Module Federation at runtime
    import('catalog/message').then((module) => {
      setMessage(module.message ?? `missing export: ${JSON.stringify(module)}`)
      setScriptCount(
        String(
          Array.from(document.scripts).filter(
            (script) => script.src === remoteEntry
          ).length
        )
      )
    })

    import('catalog/alias-message').then(
      (remote) => setAliasedProvider(`${remote.value} | ${remote.localValue}`),
      (error: Error) => setAliasedProvider(error.message)
    )

    Promise.all([
      import('catalog/callable'),
      import('catalog/object'),
      import('catalog/live'),
    ])
      .then(async ([callable, object, live]) => {
        // React can run the effect more than once; check a fresh transition.
        live.reset()
        const before = live.value
        live.update()
        const again = await import('catalog/live')
        setRemoteExports(
          `${callable.default()} | ${object.default.value} | ${live.default}:${before}:${again.value} | ${live === again}`
        )
      })
      .catch((error: Error) => setRemoteExports(error.message))

    import('catalog/shared-commonjs').then(
      (remote) => setSharedCommonJs(remote.message),
      (error: Error) => setSharedCommonJs(error.message)
    )

    const worker = new Worker(
      new URL('./federation-worker.ts', import.meta.url),
      { type: 'classic' }
    )
    worker.onmessage = ({ data }) => {
      setWorkerMessage(data.value ?? `error: ${data.error}`)
    }
    worker.postMessage('load')
    return () => worker.terminate()
  }, [])

  return (
    <>
      <p id="remote-message">{message}</p>
      <p id="aliased-provider">{aliasedProvider}</p>
      <RemoteComponent />
      <FederatedWrapper />
      <p id="worker-message">{workerMessage}</p>
      <p id="remote-script-count">{scriptCount}</p>
      <p id="remote-exports">{remoteExports}</p>
      <p id="shared-commonjs">{sharedCommonJs}</p>
    </>
  )
}
