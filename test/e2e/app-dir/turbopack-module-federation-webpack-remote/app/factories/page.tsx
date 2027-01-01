'use client'

import { getInstance } from '@module-federation/runtime-tools/runtime'
import { useEffect, useRef, useState } from 'react'

function failure(promise: Promise<unknown>) {
  return promise.then(
    () => 'unexpected success',
    (error: unknown) => (error instanceof Error ? error.message : String(error))
  )
}

async function runScenario(scenario: string) {
  switch (scenario) {
    case '#execution': {
      const sync = await failure(import('factoryCatalog/message'))
      const async = await failure(import('factoryCatalog/reject'))
      const { message } = await import('factoryCatalog/async')
      return {
        sync,
        async,
        message,
        fallbackCalls: globalThis.__factoryFallbackCalls ?? 0,
      }
    }
    case '#ordering': {
      const { message: fallback } = await import('factoryCatalog/fallback-only')
      const { message: primary } = await import('factoryCatalog/primary-only')
      const { message: collision } =
        await import('__turbopack_remote_4_1/primary-only')
      return { fallback, primary, collision }
    }
    case '#same-global': {
      const { message: available } =
        await import('sameGlobalAvailable/fallback-only')
      const guard = await failure(import('sameGlobalGuarded/fallback-only'))
      const { message: continues } =
        await import('sameGlobalContinues/fallback-only')
      return { available, guard, continues }
    }
    case '#recovery': {
      const [object, callable, ordinary] = await Promise.all([
        import('factoryCatalog/recovered-object'),
        import('factoryCatalog/recovered-callable'),
        import('factoryCatalog/primary-only'),
      ])
      const instance = getInstance()
      if (!instance) throw new Error('Missing enhanced federation instance')
      const direct = await instance.loadRemote<{ message: string }>(
        'factoryCatalog/primary-only'
      )
      const empty = await failure(import('factoryCatalog/recovered-empty'))
      return {
        object: object.message,
        callable: callable.message,
        ordinary: ordinary.message,
        direct: direct?.message,
        empty,
      }
    }
    case '#share-errors': {
      const instance = getInstance()
      if (!instance) throw new Error('Missing enhanced federation instance')
      instance.registerShared({
        'factory-share-getter': {
          version: '2.0.0',
          scope: ['share-errors'],
          get: async () => {
            throw new Error('selected shared provider failed to load')
          },
        },
        'factory-share-factory': {
          version: '2.0.0',
          scope: ['share-errors'],
          get: () => () => {
            throw new Error('selected shared factory failed to evaluate')
          },
        },
      })
      return {
        getter: await failure(import('factory-share-getter')),
        factory: await failure(import('factory-share-factory')),
      }
    }
    default:
      throw new Error(`Unknown factory scenario ${scenario}`)
  }
}

export default function FactoryPage() {
  const [result, setResult] = useState<string>()
  const started = useRef(false)
  useEffect(() => {
    if (started.current) return
    started.current = true
    runScenario(window.location.hash).then(
      (value) => setResult(JSON.stringify(value)),
      (error) => setResult(JSON.stringify({ error: String(error) }))
    )
  }, [])
  return (
    <pre id="factory-result" data-settled={result !== undefined}>
      {result}
    </pre>
  )
}

declare global {
  var __factoryFallbackCalls: number | undefined
}
