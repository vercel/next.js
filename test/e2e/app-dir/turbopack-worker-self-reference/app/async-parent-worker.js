// A worker that spawns a nested worker from inside an async chunk. The nested
// worker uses a module that this worker loaded only through that async chunk,
// so it relies on the async chunk being forwarded in its preload list.
self.onmessage = async (event) => {
  const { spawnNested } = await import('../modules/async-part')
  const reply = await spawnNested(event.data)
  self.postMessage(`${reply}|parent:via-async`)
}
