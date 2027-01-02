'use worker'

// Keeps the thread that it runs on busy.
export async function blockFor(milliseconds) {
  const start = performance.now()
  while (performance.now() - start < milliseconds) {}
  return milliseconds
}
