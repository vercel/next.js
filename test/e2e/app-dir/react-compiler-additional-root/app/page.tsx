'use client'

// The React Compiler only runs on the browser build, so this has to be a client
// component for the Babel loader to compile it.
export default function Page() {
  return <p id="page">hello world</p>
}
