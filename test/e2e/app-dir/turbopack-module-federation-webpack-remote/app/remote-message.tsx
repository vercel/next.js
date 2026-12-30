'use client'

import dynamic from 'next/dynamic'
import { getInstance, init } from '@module-federation/runtime-tools/runtime'
import { useEffect, useState } from 'react'
import { value as eagerValue } from 'eager-local'

const StaticSharedValue = dynamic(() => import('./static-shared-value'), {
  ssr: false,
})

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
  const [settled, setSettled] = useState(false)
  const [runtimeName, setRuntimeName] = useState('loading')
  const [runtimeIsolation, setRuntimeIsolation] = useState('loading')
  const [shareStrategy, setShareStrategy] = useState('loading')
  const [dynamicMessage, setDynamicMessage] = useState('loading')
  const [manifestMessage, setManifestMessage] = useState('not configured')
  const [manifestObjectMessage, setManifestObjectMessage] =
    useState('not configured')
  const [preloadedMessage, setPreloadedMessage] = useState('not configured')
  const [badManifestError, setBadManifestError] = useState('not configured')
  const [missingManifestError, setMissingManifestError] =
    useState('not configured')
  const [fallbackRemoteMessage, setFallbackRemoteMessage] = useState('loading')
  const [pluginMarker, setPluginMarker] = useState('loading')
  const [hostShared, setHostShared] = useState('loading')
  const [shared, setShared] = useState('loading')
  const [remoteShared, setRemoteShared] = useState('loading')
  const [strictError, setStrictError] = useState('loading')
  const [fallback, setFallback] = useState('loading')
  const [defaultShared, setDefaultShared] = useState('loading')
  const [workerMessage, setWorkerMessage] = useState('loading')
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
      setRuntimeName(getInstance()?.name ?? 'missing')
      setShareStrategy(getInstance()?.options.shareStrategy ?? 'missing')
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
      const [remote, fallbackRemote, unionModule, hyphenModule, caretModule] =
        await Promise.all([
          // @ts-expect-error -- provided by Module Federation at runtime
          import('catalog/message'),
          // @ts-expect-error -- configured with a failing script and a working fallback
          import('fallbackCatalog/message'),
          import('range-union'),
          import('range-hyphen'),
          import('range-v1'),
        ])
      setMessage(remote.message ?? `missing export: ${JSON.stringify(remote)}`)
      setFallbackRemoteMessage(fallbackRemote.message)
      setPluginMarker(
        Reflect.get(globalThis, '__federationPluginMarker') ?? 'missing'
      )
      const instance = getInstance()
      if (!instance) throw new Error('Enhanced federation instance is missing')
      setProviderVersions(
        [
          'shared-value',
          'unversioned-value',
          'pinned-value',
          'named-provider',
          'local-provider',
        ]
          .map((key) =>
            Object.keys(instance.shareScopeMap.default?.[key] ?? {})
              .sort()
              .join(',')
          )
          .join(';')
      )
      instance.registerRemotes([
        {
          name: 'dynamicCatalog',
          entry: remoteEntry,
          entryGlobalName: 'catalog',
          type: 'var',
        },
      ])
      const dynamicRemote = await instance.loadRemote<typeof remote>(
        'dynamicCatalog/message'
      )
      setDynamicMessage(dynamicRemote?.message ?? 'missing')
      if (process.env.NEXT_PUBLIC_MF_REMOTE_MANIFEST) {
        const fromString = await instance.loadRemote<typeof remote>(
          'catalogManifest/message'
        )
        setManifestMessage(fromString?.message ?? 'missing')
        const fromObject = await instance.loadRemote<typeof remote>(
          'catalogObject/message'
        )
        setManifestObjectMessage(fromObject?.message ?? 'missing')
        instance.registerRemotes([
          {
            name: 'dynamicManifest',
            entry: `${process.env.NEXT_PUBLIC_MF_REMOTE_MANIFEST}?dynamic=1`,
          },
        ])
        await instance.preloadRemote([
          {
            nameOrAlias: 'dynamicManifest',
            exposes: ['./message', './component'],
            resourceCategory: 'all',
          },
        ])
        const preloaded = await instance.loadRemote<typeof remote>(
          'dynamicManifest/message'
        )
        setPreloadedMessage(preloaded?.message ?? 'missing')
        const base = process.env.NEXT_PUBLIC_MF_REMOTE_MANIFEST.replace(
          /mf-manifest\.json$/,
          ''
        )
        // Invalid remotes should not poison version-first sharing in the real host.
        const invalidHost = init({
          name: 'invalidManifestHost',
          remotes: [],
          shared: {},
          shareStrategy: 'loaded-first',
        })
        invalidHost.registerRemotes([
          { name: 'badManifest', entry: `${base}invalid-manifest.json` },
          { name: 'missingManifest', entry: `${base}missing-manifest.json` },
        ])
        try {
          await invalidHost.loadRemote('badManifest/message')
        } catch (error) {
          setBadManifestError((error as Error).message)
        }
        try {
          await invalidHost.loadRemote('missingManifest/message')
        } catch (error) {
          setMissingManifestError((error as Error).message)
        }
      }
      const other = init({ name: 'independentHost', remotes: [], shared: {} })
      setRuntimeIsolation(
        getInstance((host) => host.name === 'nextHost') === instance &&
          getInstance((host) => host.name === 'independentHost') === other &&
          instance !== other
          ? 'isolated'
          : 'collided'
      )
      setRemoteShared(remote.remoteShared)
      setUnionRange(unionModule.value)
      setHyphenRange(hyphenModule.value)
      setCaretRange(caretModule.value)
    }
    load()
      .catch((error) => setMessage(`error: ${error.stack ?? error}`))
      .finally(() => setSettled(true))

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
      <p id="aliased-provider">{aliasedProvider}</p>
      <p id="remote-message" data-settled={settled}>
        {message}
      </p>
      <p id="enhanced-runtime-name">{runtimeName}</p>
      <p id="enhanced-runtime-isolation">{runtimeIsolation}</p>
      <p id="enhanced-share-strategy">{shareStrategy}</p>
      <p id="enhanced-dynamic-message">{dynamicMessage}</p>
      <p id="manifest-string-message">{manifestMessage}</p>
      <p id="manifest-object-message">{manifestObjectMessage}</p>
      <p id="manifest-preloaded-message">{preloadedMessage}</p>
      <p id="manifest-invalid-error">{badManifestError}</p>
      <p id="manifest-missing-error">{missingManifestError}</p>
      <p id="enhanced-fallback-remote">{fallbackRemoteMessage}</p>
      <p id="enhanced-plugin-marker">{pluginMarker}</p>
      <RemoteComponent />
      <FederatedWrapper />
      <p id="host-shared-message">{hostShared}</p>
      <StaticSharedValue />
      <p id="shared-message">{shared}</p>
      <p id="remote-shared-message">{remoteShared}</p>
      <p id="strict-error">{strictError}</p>
      <p id="fallback-message">{fallback}</p>
      <p id="default-shared-message">{defaultShared}</p>
      <p id="worker-message">{workerMessage}</p>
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
