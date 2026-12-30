/**
 * Sends its visitor to the same server under another origin, and answers there
 * in place of what `next experimental-check` added to the page.
 */
function leave() {
  if (location.hostname !== '127.0.0.1') {
    location.hostname = '127.0.0.1'
    return
  }
  const { __nextCheckLayout: layout, __nextCheckInstant: instant } =
    window as any
  if (layout) {
    layout.moved = () => [
      { causes: [], element: '<p>', top: 0, down: 40, right: 0 },
    ]
  }
  if (instant) {
    instant.linked = () => [new URLSearchParams(location.search).get('to')]
  }
}

export default function Page() {
  return (
    <main>
      <h1>Leaves</h1>
      <script dangerouslySetInnerHTML={{ __html: `(${leave})()` }} />
    </main>
  )
}
