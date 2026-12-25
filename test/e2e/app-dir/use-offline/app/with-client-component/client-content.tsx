'use client'

// Only this page uses this component, so its chunk is not loaded until the
// page is navigated to.
export function ClientContent() {
  return <div id="client-content">Client component loaded</div>
}
