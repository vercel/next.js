import path from 'node:path'
import { readFileSync } from 'node:fs'

type RouteEntry = {
  route_entry_id: string
  module_ident: string
  role: 'route' | 'shared'
  entry_kind?: 'server' | 'client_bootstrap'
  client_references?: Array<{
    module_ident: string
    module_path: string
    reference_kind: 'ecmascript' | 'css'
  }>
}

type EdgesReference = { offset: number; length: number }

type ChunkGraphHeader = {
  output_files: Array<{ filename: string }>
  output_file_modules: EdgesReference
  output_file_module_coverage: Array<'exact' | 'unsupported' | 'not_a_chunk'>
  chunk_groups: Array<{
    kind: 'bootstrap' | 'render_dependent' | 'async' | 'worker'
    trigger_module_index?: number
    output_file_indices: number[]
  }>
}

function readAnalyzeFile<T>(filename: string) {
  const buffer = readFileSync(filename)
  const jsonLength = buffer.readUInt32BE(0)
  const binaryStart = 4 + jsonLength
  expect(binaryStart).toBeLessThanOrEqual(buffer.length)
  return {
    header: JSON.parse(buffer.subarray(4, binaryStart).toString('utf8')) as T,
    binary: buffer.subarray(binaryStart),
  }
}

function readAnalyzeHeader<T>(filename: string): T {
  return readAnalyzeFile<T>(filename).header
}

function readRows(binary: Buffer, reference: EdgesReference): number[][] {
  const { offset, length } = reference
  expect(offset + length).toBeLessThanOrEqual(binary.length)
  const section = binary.subarray(offset, offset + length)
  const count = section.readUInt32BE(0)
  const offsets = Array.from({ length: count }, (_, i) =>
    section.readUInt32BE(4 + 4 * i)
  )
  const total = offsets.at(-1) ?? 0
  expect(section.length).toBe(4 * (1 + count + total))
  let start = 0
  return offsets.map((end) => {
    expect(end).toBeGreaterThanOrEqual(start)
    const row = Array.from({ length: end - start }, (_, i) =>
      section.readUInt32BE(4 * (1 + count + start + i))
    )
    start = end
    return row
  })
}

export function routeDataFile(directory: string, route: string): string {
  return path.join(directory, route.slice(1), 'analyze.data')
}

export function expectRouteSummaries(
  dataDir: string,
  snapshotDir: string,
  routes: string[]
) {
  const routeSummaries = JSON.parse(
    readFileSync(path.join(dataDir, 'route-summaries.json'), 'utf8')
  ) as { route: string; size: number; compressed_size: number }[]
  expect(routeSummaries.map((summary) => summary.route)).toEqual(
    expect.arrayContaining(routes)
  )
  for (const summary of routeSummaries) {
    expect(Number.isFinite(summary.size)).toBe(true)
    expect(summary.size).toBeGreaterThanOrEqual(0)
    expect(Number.isFinite(summary.compressed_size)).toBe(true)
    expect(summary.compressed_size).toBeGreaterThanOrEqual(0)
    // Recompute the route summary from its parts, including shared/traced assets.
    const header = readAnalyzeHeader<{
      output_files: { filename: string }[]
      chunk_parts: {
        output_file_index: number
        size: number
        compressed_size: number
      }[]
    }>(routeDataFile(dataDir, summary.route))
    const totals = {
      size: 0,
      compressed_size: 0,
      client: { size: 0, compressed_size: 0 },
    }
    for (const part of header.chunk_parts) {
      totals.size += part.size
      totals.compressed_size += part.compressed_size
      if (
        header.output_files[part.output_file_index].filename.startsWith(
          '[client-fs]/'
        )
      ) {
        totals.client.size += part.size
        totals.client.compressed_size += part.compressed_size
      }
    }
    expect(summary).toMatchObject(totals)
    expect(
      header.output_files.some(({ filename }) =>
        /\.(?:map|nft\.json)$/.test(filename)
      )
    ).toBe(false)
  }
  const snapshotSummaries = JSON.parse(
    readFileSync(path.join(snapshotDir, 'route-summaries.json'), 'utf8')
  )
  expect(snapshotSummaries).toEqual(routeSummaries)
}

function expectRouteEntries(
  appEntries: RouteEntry[],
  pagesEntries: RouteEntry[],
  apiEntries: RouteEntry[],
  moduleIdents: Set<string>
) {
  expect(appEntries.some((entry) => entry.entry_kind === 'server')).toBe(true)
  const routeRoots = appEntries.filter(
    (entry) => entry.role === 'route' && entry.entry_kind === 'server'
  )
  expect(routeRoots).toHaveLength(2)
  expect(new Set(routeRoots.map((entry) => entry.route_entry_id)).size).toBe(2)
  expect(
    appEntries.some((entry) => entry.entry_kind === 'client_bootstrap')
  ).toBe(true)
  const clientReferences = appEntries.flatMap(
    (entry) => entry.client_references ?? []
  )
  expect(
    clientReferences.some((reference) =>
      reference.module_path.includes('client-entry')
    )
  ).toBe(true)
  expect(
    clientReferences.some((reference) => reference.reference_kind === 'css')
  ).toBe(true)
  const rootIdents = new Set(appEntries.map((entry) => entry.module_ident))
  for (const reference of clientReferences) {
    expect(rootIdents.has(reference.module_ident)).toBe(false)
    expect(moduleIdents.has(reference.module_ident)).toBe(true)
    expect(['ecmascript', 'css']).toContain(reference.reference_kind)
  }
  expect(
    pagesEntries.some((entry) => entry.entry_kind === 'client_bootstrap')
  ).toBe(true)
  expect(pagesEntries.some((entry) => entry.role === 'shared')).toBe(true)
  expect(apiEntries.some((entry) => entry.entry_kind === 'server')).toBe(true)
  expect(
    apiEntries.some((entry) => entry.entry_kind === 'client_bootstrap')
  ).toBe(false)
  expect(apiEntries.every((entry) => !entry.client_references?.length)).toBe(
    true
  )
  for (const entry of [...appEntries, ...pagesEntries, ...apiEntries]) {
    expect(moduleIdents.has(entry.module_ident)).toBe(true)
    expect(entry).not.toHaveProperty('runtime')
    expect(entry).not.toHaveProperty('initial')
    expect(entry).not.toHaveProperty('load_scope')
  }
}

export function expectBinaryGraphs(dataDir: string) {
  const { modules } = readAnalyzeHeader<{
    modules: Array<{ ident: string }>
  }>(path.join(dataDir, 'modules.data'))
  const routeGraphs = ['/', '/legacy', '/api/ping'].map((route) => {
    const { header, binary } = readAnalyzeFile<
      ChunkGraphHeader & { route_entries: RouteEntry[] }
    >(routeDataFile(dataDir, route))
    return { header, rows: readRows(binary, header.output_file_modules) }
  })
  const [app, pages, api] = routeGraphs
  expectRouteEntries(
    app.header.route_entries,
    pages.header.route_entries,
    api.header.route_entries,
    new Set(modules.map((module) => module.ident))
  )

  for (const { header, rows } of routeGraphs) {
    for (const [i, row] of rows.entries()) {
      if (header.output_file_module_coverage[i] === 'not_a_chunk') {
        expect(row).toEqual([])
      }
    }
    for (const group of header.chunk_groups) {
      if (group.kind === 'worker') {
        expect(group.trigger_module_index).toBeDefined()
        expect(
          rows.some((row) => row.includes(group.trigger_module_index!))
        ).toBe(true)
      }
    }
  }
  expect(
    routeGraphs.some(({ header, rows }) =>
      header.output_files.some(
        (output, i) =>
          output.filename.includes('/server/chunks/') &&
          output.filename.endsWith('.js') &&
          header.output_file_module_coverage[i] === 'exact' &&
          rows[i].length > 0
      )
    )
  ).toBe(true)
  const runtimeOutputs = routeGraphs.flatMap(({ header }) =>
    header.output_files.flatMap((output, i) =>
      output.filename.includes('[turbopack]_runtime')
        ? [header.output_file_module_coverage[i]]
        : []
    )
  )
  expect(runtimeOutputs.length).toBeGreaterThan(0)
  expect(runtimeOutputs.every((coverage) => coverage === 'not_a_chunk')).toBe(
    true
  )
  const workers = routeGraphs.flatMap(({ header }) =>
    header.output_files.flatMap((output, index) =>
      output.filename.includes('/service-worker/')
        ? [header.output_file_module_coverage[index]]
        : []
    )
  )
  expect(workers.length).toBeGreaterThan(0)
  expect(workers.every((coverage) => coverage === 'not_a_chunk')).toBe(true)
  const { header: appGraph, rows: appRows } = app
  const { header: pagesGraph } = pages
  const { header: apiGraph } = api
  const sharedAppGraph = readAnalyzeHeader<ChunkGraphHeader>(
    path.join(dataDir, '_app/analyze.data')
  )
  expect(
    sharedAppGraph.chunk_groups.filter((group) => group.kind === 'bootstrap')
  ).toHaveLength(1)
  const documentGraph = readAnalyzeHeader<ChunkGraphHeader>(
    path.join(dataDir, '_document/analyze.data')
  )
  expect(documentGraph.chunk_groups).toEqual([])

  expect(
    appGraph.chunk_groups.some((group) => group.kind === 'bootstrap')
  ).toBe(true)
  expect(
    appGraph.chunk_groups.some((group) => group.kind === 'render_dependent')
  ).toBe(true)
  expect(appGraph.chunk_groups.some((group) => group.kind === 'worker')).toBe(
    true
  )
  expect(
    pagesGraph.chunk_groups.some((group) => group.kind === 'bootstrap')
  ).toBe(true)
  expect(
    apiGraph.chunk_groups.some((group) => group.kind === 'bootstrap')
  ).toBe(false)
  expect(appGraph.chunk_groups.some((group) => group.kind === 'async')).toBe(
    true
  )
  expect(
    appRows.some((row) =>
      row.some((index) => modules[index].ident.includes('client-entry'))
    )
  ).toBe(true)
  expect(
    appRows.some((row) =>
      row.some((index) => modules[index].ident.includes('/lazy'))
    )
  ).toBe(true)
  expect(appGraph.output_file_module_coverage).toContain('exact')
  const groupedFileIndices = appGraph.chunk_groups.flatMap(
    (group) => group.output_file_indices
  )
  expect(new Set(groupedFileIndices).size).toBeLessThan(
    groupedFileIndices.length
  )
  for (const index of appGraph.chunk_groups
    .filter((group) => group.kind === 'worker')
    .flatMap((group) => group.output_file_indices)) {
    expect(appGraph.output_file_module_coverage[index]).toBe('not_a_chunk')
    expect(appRows[index]).toEqual([])
  }
  expect(
    appRows.some(
      (row, index) =>
        appGraph.output_files[index].filename.endsWith('.css') &&
        row.some((module) => modules[module].ident.includes('page.css'))
    )
  ).toBe(true)
  expect(
    appGraph.chunk_groups.some(
      (group) =>
        group.kind === 'render_dependent' &&
        group.output_file_indices.some((index) =>
          appRows[index].some((module) =>
            modules[module].ident.includes('client-entry')
          )
        )
    )
  ).toBe(true)
  expect(
    pagesGraph.chunk_groups.filter((group) => group.kind === 'bootstrap').length
  ).toBeGreaterThanOrEqual(2)
}
