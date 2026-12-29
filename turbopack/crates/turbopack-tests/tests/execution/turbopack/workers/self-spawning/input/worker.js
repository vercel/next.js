// A worker that spawns another instance of itself. Its name is its depth, and the last instance
// stops spawning.
const depth = Number(self.name)
if (depth < 3) {
  new Worker(new URL('./worker.js', import.meta.url), {
    name: String(depth + 1),
  })
}
self.postMessage(depth)
