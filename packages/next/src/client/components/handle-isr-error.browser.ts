'use turbopack: no side effects'

// Browser variant of `./handle-isr-error`. ISR prerendering only runs on the
// server, so this is a no-op in the browser bundle.
export function handleISRError() {}
