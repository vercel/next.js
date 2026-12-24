'use client'
import { useEffect, useState } from 'react'

export default function ServiceWorkerPage() {
  const [swReady, setSwReady] = useState(false)
  const [workerA, setWorkerA] = useState('default')
  const [workerB, setWorkerB] = useState('default')

  useEffect(() => {
    let active = true
    async function register() {
      await navigator.serviceWorker.register('/sw-cache-worker.js', {
        scope: '/',
      })
      await navigator.serviceWorker.ready
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) => {
          navigator.serviceWorker.addEventListener(
            'controllerchange',
            resolve,
            { once: true }
          )
        })
      }
      if (active) setSwReady(true)
    }
    register()
    return () => {
      active = false
    }
  }, [])

  return (
    <div>
      <p id="sw-state">{swReady ? 'ready' : 'pending'}</p>
      <button
        id="run-workers"
        disabled={!swReady}
        onClick={() => {
          const a = new Worker(new URL('../worker', import.meta.url))
          a.addEventListener('message', (event) => {
            setWorkerA(event.data)
          })
          const b = new Worker(new URL('../worker-b', import.meta.url))
          b.addEventListener('message', (event) => {
            setWorkerB(event.data)
          })
        }}
      >
        Run cached workers
      </button>
      <p id="worker-a">{workerA}</p>
      <p id="worker-b">{workerB}</p>
    </div>
  )
}
