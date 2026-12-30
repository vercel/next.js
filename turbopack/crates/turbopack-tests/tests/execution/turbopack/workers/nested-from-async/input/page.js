// A page-spawned worker loads an async chunk that spawns a nested worker. The
// nested worker uses a module (`async-only.js`) that its parent loaded only
// through that async chunk. The nested worker's loader is created inside the
// async chunk group with that group's availability, so `async-only.js` is left
// out of the nested worker's chunks; the nested worker gets it through the
// preload list of its parent's loaded chunks at runtime.
const parent = new Worker(new URL('./parent-worker.js', import.meta.url), {
  name: 'parent',
})
// The parent worker loads the async chunk when it gets a message.
parent.postMessage('spawn')
