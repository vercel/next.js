'use client'

export default function Page() {
  return (
    <button
      id="connect-self"
      onClick={() => {
        new SharedWorker(new URL('./shared-self.js', import.meta.url), {
          name: 'shared-self',
        }).port.start()
      }}
    >
      Connect
    </button>
  )
}
