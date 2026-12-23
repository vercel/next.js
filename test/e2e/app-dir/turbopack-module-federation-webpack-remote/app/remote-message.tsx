'use client'

import dynamic from 'next/dynamic'
import { useEffect, useState } from 'react'
import { value as eagerValue } from 'eager-local'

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
  const [hostShared, setHostShared] = useState('loading')
  const [shared, setShared] = useState('loading')
  const [remoteShared, setRemoteShared] = useState('loading')
  const [strictError, setStrictError] = useState('loading')
  const [fallback, setFallback] = useState('loading')
  const [defaultShared, setDefaultShared] = useState('loading')
  const [workerMessage, setWorkerMessage] = useState('loading')
  const [scriptCount, setScriptCount] = useState('loading')
  const [remoteExports, setRemoteExports] = useState('loading')
  const [sharedCommonJs, setSharedCommonJs] = useState('loading')
  const [consumedCommonJs, setConsumedCommonJs] = useState('loading')
  const [providerVersions, setProviderVersions] = useState('loading')
  const [unionRange, setUnionRange] = useState('loading')
  const [hyphenRange, setHyphenRange] = useState('loading')
  const [caretRange, setCaretRange] = useState('loading')
  const [prefixFallback, setPrefixFallback] = useState('loading')

  useEffect(() => {
    async function load() {
      const remoteEntry = `${process.env.NEXT_PUBLIC_MF_REMOTE_ORIGIN}/browser/remoteEntry`
      // Federation should attach to this in-flight script instead of adding a duplicate.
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
      setMessage(remote.message ?? `missing export: ${JSON.stringify(remote)}`)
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

    Promise.all([
      import('shared-class-consumer'),
      import('shared-object-consumer'),
    ])
      .then(([klass, object]) => {
        const classIdentity =
          typeof klass.self === 'function' && klass.default === klass.self()
        const objectIdentity = object.default === object.self()
        setConsumedCommonJs(
          `${classIdentity} | ${objectIdentity} | ${object.value}`
        )
      })
      .catch((error: Error) => setConsumedCommonJs(error.message))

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
      <p id="host-shared-message">{hostShared}</p>
      <p id="shared-message">{shared}</p>
      <p id="remote-shared-message">{remoteShared}</p>
      <p id="strict-error">{strictError}</p>
      <p id="fallback-message">{fallback}</p>
      <p id="default-shared-message">{defaultShared}</p>
      <p id="worker-message">{workerMessage}</p>
      <p id="remote-script-count">{scriptCount}</p>
      <p id="remote-exports">{remoteExports}</p>
      <p id="shared-commonjs">{sharedCommonJs}</p>
      <p id="consumed-commonjs">{consumedCommonJs}</p>
      <p id="provider-versions">{providerVersions}</p>
      <p id="union-range">{unionRange}</p>
      <p id="hyphen-range">{hyphenRange}</p>
      <p id="caret-range">{caretRange}</p>
      <p id="prefix-fallback">{prefixFallback}</p>
      <p id="eager-value">{eagerValue}</p>
    </>
  )
}
