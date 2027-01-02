const CACHE_NAME = 'turbopack-worker-cache-test'

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .delete(CACHE_NAME)
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (!url.pathname.includes('turbopack-worker')) {
    return
  }

  // Serve the cached Response directly so Chrome uses the cached response URL
  // as the worker's `location`, reproducing issue #103847.
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(event.request)
      if (cached) {
        return cached
      }
      const response = await fetch(event.request)
      if (response.ok) {
        await cache.put(event.request, response.clone())
      }
      return response
    })
  )
})
