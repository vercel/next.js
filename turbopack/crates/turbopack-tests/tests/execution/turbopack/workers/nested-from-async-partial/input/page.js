// Two page-spawned workers load the same async chunk, which spawns a nested
// worker. The nested worker uses `w2only.js`, which only the second worker has
// loaded. Created from the first worker, the nested worker must still get it.
new Worker(new URL('./w1.js', import.meta.url), { name: 'w1' })
new Worker(new URL('./w2.js', import.meta.url), { name: 'w2' })
