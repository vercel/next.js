'use client'

import dynamic from 'next/dynamic'
import { useEffect, useState } from 'react'
import { value as eagerValue } from 'eager-local'

const RemoteComponent = dynamic(
  // @ts-expect-error -- provided by Module Federation at runtime
  () => import('catalog/component'),
  { ssr: false, loading: () => <p>loading remote component</p> }
)

export function RemoteMessage() {
  const [message, setMessage] = useState('loading')
  const [aliasedProvider, setAliasedProvider] = useState('loading')
  const [hostShared, setHostShared] = useState('loading')
  const [shared, setShared] = useState('loading')
  const [remoteShared, setRemoteShared] = useState('loading')
  const [strictError, setStrictError] = useState('loading')
  const [fallback, setFallback] = useState('loading')
  const [defaultShared, setDefaultShared] = useState('loading')
  const [workerMessage, setWorkerMessage] = useState('loading')
  const [scriptCount, setScriptCount] = useState('loading')
  const [providerVersions, setProviderVersions] = useState('loading')
  const [unionRange, setUnionRange] = useState('loading')
  const [hyphenRange, setHyphenRange] = useState('loading')
  const [caretRange, setCaretRange] = useState('loading')
  const [prefixFallback, setPrefixFallback] = useState('loading')

  useEffect(() => {
    async function load() {
      const remoteEntry = `${process.env.NEXT_PUBLIC_MF_REMOTE_ORIGIN}/browser/remoteEntry.js`
      // Insert the remote entry first. Federation should attach to this in-flight script rather
      // than adding a duplicate tag.
      if (
        !Array.from(document.scripts).some(
          (script) => script.src === remoteEntry
        )
      ) {
        const script = document.createElement('script')
        script.src = remoteEntry
        document.head.appendChild(script)
      }

      // Exercise the shared keys before loading the message expose, without
      // serializing independent dev lazy-compilation requests.
      const [
        fallbackModule,
        defaultSharedModule,
        prefixModule,
        hostSharedModule,
        sharedModule,
        strictMismatch,
      ] = await Promise.all([
        import('local-fallback'),
        import('default-shared'),
        import('prefix/item'),
        import('shared-value'),
        import('remote-shared'),
        import('strict-remote-shared').then(
          () => 'strict version unexpectedly accepted',
          (error: Error) => error.message
        ),
      ])
      setFallback(fallbackModule.value)
      setDefaultShared(defaultSharedModule.value)
      setHostShared(hostSharedModule.value)
      setShared(sharedModule.value)
      setPrefixFallback(prefixModule.value)
      setStrictError(strictMismatch)
      const [remote, versions, unionModule, hyphenModule, caretModule] =
        await Promise.all([
          // @ts-expect-error -- provided by Module Federation at runtime
          import('catalog/message'),
          import('catalog/versions'),
          import('range-union'),
          import('range-hyphen'),
          import('range-v1'),
        ])
      setMessage(remote.message)
      setRemoteShared(remote.remoteShared)
      setProviderVersions(versions.getProviderVersions().join(';'))
      setUnionRange(unionModule.value)
      setHyphenRange(hyphenModule.value)
      setCaretRange(caretModule.value)
      setScriptCount(
        String(
          Array.from(document.scripts).filter(
            (script) => script.src === remoteEntry
          ).length
        )
      )
    }
    load().catch((error) => setMessage(`error: ${error.stack ?? error}`))

    import('catalog/alias-message').then(
      (remote) => setAliasedProvider(remote.value),
      (error: Error) => setAliasedProvider(error.message)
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
      <p id="host-shared-message">{hostShared}</p>
      <p id="shared-message">{shared}</p>
      <p id="remote-shared-message">{remoteShared}</p>
      <p id="strict-error">{strictError}</p>
      <p id="fallback-message">{fallback}</p>
      <p id="default-shared-message">{defaultShared}</p>
      <p id="worker-message">{workerMessage}</p>
      <p id="remote-script-count">{scriptCount}</p>
      <p id="provider-versions">{providerVersions}</p>
      <p id="union-range">{unionRange}</p>
      <p id="hyphen-range">{hyphenRange}</p>
      <p id="caret-range">{caretRange}</p>
      <p id="prefix-fallback">{prefixFallback}</p>
      <p id="eager-value">{eagerValue}</p>
    </>
  )
}
