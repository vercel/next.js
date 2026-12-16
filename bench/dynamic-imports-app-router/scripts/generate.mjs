#!/usr/bin/env node
// Generates an App Router app that stresses async chunking: many dynamic `import()`s, nested
// several levels deep, with targets shared between many pages, on both the client and the server.
//
// Everything under `app/`, `lib/`, `lazy/` and `server-lazy/` is generated (and gitignored), and
// is deleted and regenerated on every run. The output only depends on the arguments.
//
// Module graph:
//
// - `lib/l{i}.ts`: shared library modules. Popular ones (low indices) are imported much more often
//   than others (Zipf distribution), so pages and lazy modules overlap partially in what they have
//   already loaded. That partial overlap is what makes the async chunking modes differ.
// - `lazy/z{i}.tsx`: client components in `--depth` layers. Each one statically imports a few lib
//   modules and, on mount, dynamically imports `--nested` lazy components of the next layer. A
//   fraction (`--cycles`) of the modules that are imported by other lazy modules also imports one
//   of its ancestors, creating `import()` cycles.
// - `server-lazy/s{i}.tsx`: the same shape for server components, using `await import()`.
// - `app/p{k}/page.tsx`: pages. Each page statically imports a few lib modules (different per
//   page), renders a client entry that dynamically imports `--page-imports` first-layer lazy
//   components, and awaits `--page-imports` first-layer server-lazy modules. Lazy targets are
//   also picked with a Zipf distribution, so popular ones are shared by many pages.
//
// Every lazy module runs all of its dynamic imports, but renders only the ones that aren't rendered
// on the page yet (`lazy/claim.ts`). So `import()` cycles terminate, each reachable lazy module
// renders once per page, and every dynamic import reachable from a page runs. Every lazy client
// component sets `data-lazy-loaded` once mounted, so loading a page in a browser walks the whole
// client import graph.

import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    pages: { type: 'string', default: '600' },
    libs: { type: 'string', default: '1000' },
    lazy: { type: 'string', default: '900' },
    'server-lazy': { type: 'string', default: '600' },
    depth: { type: 'string', default: '4' },
    nested: { type: 'string', default: '3' },
    'page-imports': { type: 'string', default: '6' },
    cycles: { type: 'string', default: '0.05' },
    seed: { type: 'string', default: '1' },
    help: { type: 'boolean', short: 'h' },
  },
})

if (values.help) {
  console.log(`Usage: node scripts/generate.mjs [options]

  --pages <n>         pages (default 600)
  --libs <n>          shared library modules (default 1000)
  --lazy <n>          lazily imported client components (default 900)
  --server-lazy <n>   lazily imported server modules (default 600)
  --depth <n>         layers of nested dynamic imports (default 4)
  --nested <n>        dynamic imports per lazy module, into the next layer (default 3)
  --page-imports <n>  dynamic imports per page, client and server each (default 6)
  --cycles <r>        fraction of imported lazy modules that also import an ancestor (default 0.05)
  --seed <n>          random seed (default 1)`)
  process.exit(0)
}

function int(name, min) {
  const value = Number(values[name])
  if (!Number.isInteger(value) || value < min) {
    console.error(`--${name} must be an integer >= ${min}`)
    process.exit(1)
  }
  return value
}

const PAGES = int('pages', 1)
const LIBS = int('libs', 1)
const LAZY = int('lazy', 1)
const SERVER_LAZY = int('server-lazy', 1)
const DEPTH = int('depth', 1)
const NESTED = int('nested', 0)
const PAGE_IMPORTS = int('page-imports', 0)
const CYCLES = Number(values.cycles)
if (!(CYCLES >= 0 && CYCLES <= 1)) {
  console.error('--cycles must be between 0 and 1')
  process.exit(1)
}

// mulberry32
let state = int('seed', 0) >>> 0
function random() {
  state = (state + 0x6d2b79f5) >>> 0
  let t = state
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const randInt = (min, max) => min + Math.floor(random() * (max - min + 1))

// Zipf-distributed index in [0, n): index i has weight 1 / (i + 1).
const zipfTables = new Map()
function zipf(n) {
  let table = zipfTables.get(n)
  if (!table) {
    table = []
    let sum = 0
    for (let i = 0; i < n; i++) {
      sum += 1 / (i + 1)
      table.push(sum)
    }
    zipfTables.set(n, table)
  }
  const target = random() * table[table.length - 1]
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (table[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}
// `count` distinct Zipf-distributed picks from `items`.
function pickZipf(items, count) {
  const picked = new Set()
  count = Math.min(count, items.length)
  while (picked.size < count) picked.add(items[zipf(items.length)])
  return [...picked]
}

const ROOT = path.resolve(import.meta.dirname, '..')
for (const dir of ['app', 'lib', 'lazy', 'server-lazy']) {
  fs.rmSync(path.join(ROOT, dir), { recursive: true, force: true })
}
let files = 0
function write(file, content) {
  const full = path.join(ROOT, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
  files++
}

// Split [0, n) into `DEPTH` layers, the first layer the largest.
function layers(n) {
  const result = Array.from({ length: DEPTH }, () => [])
  for (let i = 0; i < n; i++) {
    result[Math.min(DEPTH - 1, Math.floor((i / n) * DEPTH))].push(i)
  }
  return result
}

// --- lib modules: about 0.7 KB of code each ---
const libIndices = Array.from({ length: LIBS }, (_, i) => i)
for (let i = 0; i < LIBS; i++) {
  // Import up to 2 lib modules with a higher index, so the graph has no static cycles.
  const deps =
    i + 1 < LIBS ? pickZipf(libIndices.slice(i + 1), randInt(0, 2)) : []
  const table = Array.from({ length: 24 }, () => randInt(0, 1e6))
  write(
    `lib/l${i}.ts`,
    `${deps.map((d) => `import { value as l${d} } from './l${d}'`).join('\n')}

const TABLE_${i} = ${JSON.stringify(table)}

function mix${i}(input: number): number {
  let acc = input ^ ${randInt(1, 1e9)}
  for (const entry of TABLE_${i}) {
    acc = (acc * 31 + entry) % 1000003
    if (acc % 7 === ${randInt(0, 6)}) acc = acc ^ (entry << 3)
  }
  return acc
}

export function describe${i}(input: number): string {
  const parts: string[] = []
  for (let n = 0; n < ${randInt(3, 6)}; n++) {
    parts.push(\`l${i}-\${n}-\${mix${i}(input + n).toString(36)}\`)
  }
  return parts.join(' ')
}

export const value: number = mix${i}(${randInt(1, 1000)})${deps.map((d) => ` + l${d}`).join('')}
`
  )
}

function libImports(count) {
  return pickZipf(libIndices, count)
}
const libSum = (libs) =>
  libs.length ? libs.map((l) => `l${l}`).join(' + ') : '0'
const libImportLines = (libs, prefix) =>
  libs.map((l) => `import { value as l${l} } from '${prefix}/l${l}'`).join('\n')

// --- lazy client components ---

// Builds the import() graph of `n` lazy modules: each module imports `NESTED` modules of the next
// layer (Zipf-distributed). A fraction `CYCLES` of the modules that have ancestors also imports one
// of its ancestors, which closes an `import()` cycle.
function lazyGraph(n) {
  const layerList = layers(n)
  const layerOf = []
  layerList.forEach((list, layer) => list.forEach((i) => (layerOf[i] = layer)))
  const targetsOf = []
  for (let i = 0; i < n; i++) {
    const layer = layerOf[i]
    targetsOf[i] =
      layer + 1 < DEPTH ? pickZipf(layerList[layer + 1], NESTED) : []
  }
  const importers = Array.from({ length: n }, () => [])
  targetsOf.forEach((targets, i) =>
    targets.forEach((t) => importers[t].push(i))
  )
  let cycleEdges = 0
  for (let i = 0; i < n; i++) {
    if (importers[i].length === 0 || random() >= CYCLES) continue
    const ancestors = new Set()
    const stack = [...importers[i]]
    while (stack.length) {
      const a = stack.pop()
      if (ancestors.has(a)) continue
      ancestors.add(a)
      stack.push(...importers[a])
    }
    const list = [...ancestors].sort((a, b) => a - b)
    targetsOf[i].push(list[Math.floor(random() * list.length)])
    cycleEdges++
  }
  return { targetsOf, cycleEdges, layerList }
}

const clientGraph = lazyGraph(LAZY)
const lazyLayers = clientGraph.layerList
const clientCycleEdges = clientGraph.cycleEdges
let clientDynamicImports = 0

// Shared by the client and the server tree: keeps the items whose id isn't rendered on the page yet,
// and marks them as rendered.
write(
  'lazy/claim.ts',
  `export function claim<T>(rendered: Set<string>, ids: string[], items: T[]): T[] {
  return items.filter((_, n) => {
    if (rendered.has(ids[n])) return false
    rendered.add(ids[n])
    return true
  })
}

export type ServerLazyModule = {
  default: (props: { rendered: Set<string> }) => Promise<React.ReactNode>
}
`
)
// The ids of the lazy client components rendered on the page, provided by the page's client entry.
write(
  'lazy/rendered.ts',
  `import { createContext } from 'react'

export const Rendered = createContext<Set<string>>(new Set())
`
)

function clientLoader(targets, prefix) {
  return `const ids = [${targets.map((t) => `'z${t}'`).join(', ')}]
const loaders: Array<() => Promise<{ default: ComponentType }>> = [
${targets.map((t) => `  () => import('${prefix}/z${t}'),`).join('\n')}
]`
}

// Runs every dynamic import, then renders the components that aren't rendered on the page yet.
const clientRenderer = `function useLazy(rendered: Set<string>): ComponentType[] {
  const [loaded, setLoaded] = useState<ComponentType[]>([])
  useEffect(() => {
    let active = true
    Promise.all(loaders.map((load) => load())).then((modules) => {
      if (active) {
        setLoaded(claim(rendered, ids, modules).map((m) => m.default))
      }
    })
    return () => {
      active = false
    }
  }, [rendered])
  return loaded
}`

for (let i = 0; i < LAZY; i++) {
  const libs = libImports(randInt(2, 5))
  const targets = clientGraph.targetsOf[i]
  clientDynamicImports += targets.length
  write(
    `lazy/z${i}.tsx`,
    `'use client'

import { useContext, useEffect, useState, type ComponentType } from 'react'
import { claim } from './claim'
import { Rendered } from './rendered'
${libImportLines(libs, '@/lib')}

${clientLoader(targets, '.')}

${clientRenderer}

export default function Z${i}() {
  const children = useLazy(useContext(Rendered))
  return (
    <div data-lazy-loaded="z${i}" data-value={${libSum(libs)}}>
      {children.map((Child, n) => (
        <Child key={n} />
      ))}
    </div>
  )
}
`
  )
}

// --- lazy server modules ---
const serverGraph = lazyGraph(SERVER_LAZY)
const serverLayers = serverGraph.layerList
const serverCycleEdges = serverGraph.cycleEdges
let serverDynamicImports = 0
for (let i = 0; i < SERVER_LAZY; i++) {
  const libs = libImports(randInt(2, 5))
  const targets = serverGraph.targetsOf[i]
  serverDynamicImports += targets.length
  write(
    `server-lazy/s${i}.tsx`,
    `${libImportLines(libs, '@/lib')}
import { describe${libs[0]} } from '@/lib/l${libs[0]}'
import { claim, type ServerLazyModule } from '@/lazy/claim'

export default async function S${i}({ rendered }: { rendered: Set<string> }) {
  const modules: ServerLazyModule[] = await Promise.all([
${targets.map((t) => `    import('./s${t}'),`).join('\n')}
  ])
  const children = claim(rendered, [${targets.map((t) => `'s${t}'`).join(', ')}], modules)
  return (
    <section data-server-lazy="s${i}" title={describe${libs[0]}(${i})}>
      {${libSum(libs)}}
      {children.map((m, n) => {
        const Child = m.default
        return <Child key={n} rendered={rendered} />
      })}
    </section>
  )
}
`
  )
}

// --- app ---
write(
  'app/layout.tsx',
  `export const metadata = { title: 'dynamic imports benchmark' }

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
`
)
const pageLinks = Array.from({ length: Math.min(PAGES, 50) }, (_, k) => k)
write(
  'app/page.tsx',
  `import Link from 'next/link'

export default function Home() {
  return (
    <ul>
${pageLinks.map((k) => `      <li><Link href="/p${k}">p${k}</Link></li>`).join('\n')}
    </ul>
  )
}
`
)

for (let k = 0; k < PAGES; k++) {
  const pageLibs = libImports(randInt(3, 8))
  const entryLibs = libImports(randInt(3, 8))
  const clientTargets = pickZipf(lazyLayers[0], PAGE_IMPORTS)
  const serverTargets = pickZipf(serverLayers[0], PAGE_IMPORTS)
  clientDynamicImports += clientTargets.length
  serverDynamicImports += serverTargets.length
  write(
    `app/p${k}/entry.tsx`,
    `'use client'

import { useEffect, useState, type ComponentType } from 'react'
import { claim } from '@/lazy/claim'
import { Rendered } from '@/lazy/rendered'
${libImportLines(entryLibs, '@/lib')}

${clientLoader(clientTargets, '@/lazy')}

${clientRenderer}

export default function Entry() {
  const [rendered] = useState(() => new Set<string>())
  const children = useLazy(rendered)
  return (
    <main data-entry="p${k}" data-value={${libSum(entryLibs)}}>
      <Rendered.Provider value={rendered}>
        {children.map((Child, n) => (
          <Child key={n} />
        ))}
      </Rendered.Provider>
    </main>
  )
}
`
  )
  write(
    `app/p${k}/page.tsx`,
    `${libImportLines(pageLibs, '@/lib')}
import { claim, type ServerLazyModule } from '@/lazy/claim'
import Entry from './entry'

export default async function Page() {
  const rendered = new Set<string>()
  const modules: ServerLazyModule[] = await Promise.all([
${serverTargets.map((t) => `    import('@/server-lazy/s${t}'),`).join('\n')}
  ])
  const lazy = claim(rendered, [${serverTargets.map((t) => `'s${t}'`).join(', ')}], modules)
  return (
    <>
      <h1 data-value={${libSum(pageLibs)}}>p${k}</h1>
      {lazy.map((m, n) => {
        const Child = m.default
        return <Child key={n} rendered={rendered} />
      })}
      <Entry />
    </>
  )
}
`
  )
}

console.table({
  seed: Number(values.seed),
  pages: PAGES,
  libs: LIBS,
  'lazy client modules': LAZY,
  'lazy server modules': SERVER_LAZY,
  depth: DEPTH,
  'client import() sites': clientDynamicImports,
  'client cycle edges': clientCycleEdges,
  'server import() sites': serverDynamicImports,
  'server cycle edges': serverCycleEdges,
  files,
})
