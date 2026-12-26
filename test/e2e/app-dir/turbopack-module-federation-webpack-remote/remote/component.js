// Let the rendering host create the element: App Router uses vendored React,
// which may be a different version from the fixture's installed React.
export default function WebpackRemoteComponent({ createElement }) {
  return createElement(
    'p',
    { id: 'remote-react-component' },
    'next/dynamic from webpack remote'
  )
}
