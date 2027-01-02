// Walks two `import()` cycles, entering each through a different async parent:
// - `a` and `b` load each other, entered through `p` (-> `a`) or `q` (-> `b`).
// - `c`, `d` and `e` load each other, entered through `r` (-> `c`), `s` (-> `d`) or `t` (-> `e`).
// - `f` loads itself, entered through `p` or `q`.
// Each entry point walks the whole cycle, so every async loader of the cycle is used.

export type Entry = 'p' | 'q' | 'r' | 's' | 't'

export async function walk(entry: Entry): Promise<string> {
  switch (entry) {
    case 'p': {
      const { viaA, viaF } = await import('./cycles/p')
      const a = await viaA()
      const b = await a.loadB()
      const a2 = await b.loadA()
      return [a.name, b.name, a2.name, await viaF(3)].join(',')
    }
    case 'q': {
      const { viaB, viaF } = await import('./cycles/q')
      const b = await viaB()
      const a = await b.loadA()
      const b2 = await a.loadB()
      return [b.name, a.name, b2.name, await viaF(2)].join(',')
    }
    case 'r': {
      const { viaC } = await import('./cycles/r')
      const c = await viaC()
      const d = await c.loadD()
      const e = await d.loadE()
      return [c.name, d.name, e.name, (await e.loadC()).name].join(',')
    }
    case 's': {
      const { viaD } = await import('./cycles/s')
      const d = await viaD()
      const e = await d.loadE()
      const c = await e.loadC()
      return [d.name, e.name, c.name, (await c.loadD()).name].join(',')
    }
    case 't': {
      const { viaE } = await import('./cycles/t')
      const e = await viaE()
      const c = await e.loadC()
      const d = await c.loadD()
      return [e.name, c.name, d.name, (await d.loadE()).name].join(',')
    }
    default:
      throw new Error(`unknown entry ${entry satisfies never}`)
  }
}

export const expected: Record<Entry, string> = {
  p: 'a,b,a,f done',
  q: 'b,a,b,f done',
  r: 'c,d,e,c',
  s: 'd,e,c,d',
  t: 'e,c,d,e',
}
