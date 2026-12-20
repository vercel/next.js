import { Component, useMemo, useState } from 'react-shaped'
import { Fragment, jsx, jsxs } from 'react-shaped/jsx-runtime'

// `useState`, `useMemo`, `jsx` and `jsxs` never read `this`, so these calls need no `(0, …)`.
export function App() {
  const [count] = useState(0)
  const doubled = useMemo(() => count * 2, [count])
  return jsxs(Fragment, {
    children: [jsx('p', { children: count }), jsx('p', { children: doubled })],
  })
}

// `Component` reads `this`, so this call keeps the wrapper.
export function callComponent() {
  return Component({}, {}, null)
}
