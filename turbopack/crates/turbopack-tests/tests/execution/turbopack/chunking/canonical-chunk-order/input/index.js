const fs = require('fs')
const path = require('path')

// The chunks of a chunk group are emitted in a canonical order (by the smallest sort key in each
// chunk: a module identifier, or for a batch the identifier of its first module), not in an order
// that depends on the chunk sizes. Here the chunks of `g1` (one per set of chunk groups that its
// modules are in: {g1}, {g1, g2}, {g1, g3}, {g1, g2, g3}) have sizes in a different order than their
// module identifiers.
it('loads the chunks of a chunk group in a canonical order', async () => {
  const requested = []
  globalThis.__turbopack_ensure_chunk__ = (chunkPath) => {
    requested.push(chunkPath)
    // `undefined`: the chunk can be required right away.
    return undefined
  }
  let g1
  try {
    g1 = await import('./g1.js')
  } finally {
    delete globalThis.__turbopack_ensure_chunk__
  }

  const values = { a: g1.a, b: g1.b, c: g1.c, d: g1.d }
  for (const [name, value] of Object.entries(values)) {
    expect(value.startsWith(`${name}0: `)).toBe(true)
  }
  const markers = Object.entries(values).map(([name, value]) => [
    name,
    value.slice(0, 20),
  ])
  const output = path.join(process.cwd(), 'output')
  const payloads = requested
    .map((chunkPath) => {
      const code = fs.readFileSync(
        path.join(output, path.basename(chunkPath)),
        'utf8'
      )
      return markers
        .filter(([, marker]) => code.includes(marker))
        .map(([name]) => name)
    })
    .filter((names) => names.length > 0)

  // One chunk per part, since the parts are in different sets of chunk groups.
  expect(payloads).toEqual([['a'], ['b'], ['c'], ['d']])
})

it('imports the other chunk groups', async () => {
  const g2 = await import('./g2.js')
  const g3 = await import('./g3.js')
  expect(g2.b.startsWith('b0: ')).toBe(true)
  expect(g3.c.startsWith('c0: ')).toBe(true)
})
