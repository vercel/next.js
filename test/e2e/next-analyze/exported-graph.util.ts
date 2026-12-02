type GraphRecord =
  | { type: 'meta' | 'part' | 'route' }
  | {
      type: 'module'
      ident: string
      path: string
      dependencies: { async: string[] }
    }
  | {
      type: 'output'
      route: string
      modules: string[]
      async_loaders: string[]
      coverage: string
    }
  | {
      type: 'group'
      route: string
      kind: string
      trigger_join: string
      trigger_module_ident: string | null
    }

export function expectExportedGraphJoins(records: GraphRecord[]) {
  const outputs = records.filter((record) => record.type === 'output')
  const outputRecords = outputs.filter((record) => record.route === '/')
  for (const output of outputs) {
    expect(output.modules).toEqual([...output.modules].sort())
    expect(output.async_loaders).toEqual([...output.async_loaders].sort())
  }

  const modules = records.filter((record) => record.type === 'module')
  const clientEntries = modules.filter(
    (record) =>
      record.path.endsWith('/app/client-entry.tsx') &&
      record.ident.includes('[app-client]')
  )
  const asyncTargets = modules.filter(
    (record) =>
      record.ident.includes('[app-client]') &&
      (record.path.endsWith('/app/async-target.ts') ||
        record.path.endsWith('/app/dynamic-target.tsx'))
  )
  expect(clientEntries.length).toBeGreaterThan(0)
  expect(
    asyncTargets.some((record) => record.path.endsWith('/app/async-target.ts'))
  ).toBe(true)
  expect(
    asyncTargets.some(
      (record) =>
        record.path.endsWith('/app/dynamic-target.tsx') &&
        record.ident.includes('next/dynamic entry')
    )
  ).toBe(true)
  const loaderTargets = asyncTargets.filter(
    (target) =>
      target.ident.includes('next/dynamic entry') ||
      target.path.endsWith('/app/async-target.ts')
  )
  const asyncDependencies = clientEntries.flatMap(
    (record) => record.dependencies.async
  )
  const importerOutputs = outputRecords.filter((record) =>
    clientEntries.some((entry) => record.modules.includes(entry.ident))
  )
  expect(importerOutputs.length).toBeGreaterThan(0)
  for (const target of loaderTargets) {
    // The import graph records the target, not a synthetic loader module.
    expect(asyncDependencies).toContain(target.ident)
    expect(
      importerOutputs.some((output) =>
        output.async_loaders.includes(target.ident)
      )
    ).toBe(true)
  }

  for (const target of asyncTargets) {
    expect(
      outputRecords.some((output) => output.modules.includes(target.ident))
    ).toBe(true)
  }

  for (const output of importerOutputs) {
    expect(output.coverage).toBe('exact')
    // Joining a loader's target must not attribute that target to the importer.
    for (const target of asyncTargets) {
      expect(output.modules).not.toContain(target.ident)
    }
  }
  expect(
    outputRecords
      .flatMap((record) => record.modules)
      .some((ident) => ident.endsWith('async loader)'))
  ).toBe(false)

  // A web worker loader is created while chunking and isn't a module of the analyzed graph.
  const workerModules = modules.filter(
    (record) =>
      record.ident.includes('[app-client]') &&
      record.path.endsWith('/app/analyze-worker.ts')
  )
  expect(workerModules.length).toBe(1)
  for (const workerModule of workerModules) {
    expect(
      outputRecords.some((output) =>
        output.modules.includes(workerModule.ident)
      )
    ).toBe(true)
  }
  expect(
    outputRecords
      .flatMap((record) => record.modules)
      .some((ident) => ident.endsWith('worker loader)'))
  ).toBe(false)

  const modulesByIdent = new Map(
    modules.map((record) => [record.ident, record])
  )
  const allAsyncDependencies = new Set(
    modules.flatMap((module) => module.dependencies.async)
  )
  const groups = records.filter((record) => record.type === 'group')
  const asyncGroups = groups.filter((record) => record.kind === 'async')
  for (const group of groups.filter(
    (record) => record.kind === 'async' || record.kind === 'worker'
  )) {
    expect(group.trigger_join).toBe('joined')
    expect(
      outputs.some(
        (output) =>
          output.route === group.route &&
          output[group.kind === 'async' ? 'async_loaders' : 'modules'].includes(
            group.trigger_module_ident
          )
      )
    ).toBe(true)
  }
  expect(asyncGroups.length).toBeGreaterThan(0)
  for (const record of asyncGroups) {
    expect(record.trigger_join).toBe('joined')
    const target = modulesByIdent.get(record.trigger_module_ident)
    expect(target).toBeDefined()
    expect(record.trigger_module_ident).toBe(target.ident)
    expect(allAsyncDependencies.has(target.ident)).toBe(true)
  }
  const expectedTargets = [
    ...loaderTargets,
    ...modules.filter(
      (module) =>
        module.path.endsWith('/app/lazy.ts') &&
        module.ident.includes('[app-client]')
    ),
    ...modules.filter(
      (module) =>
        module.ident.includes('node:os') && module.ident.includes('[external]')
    ),
  ]
  expect(
    expectedTargets.some((target) => target.path.endsWith('/app/lazy.ts'))
  ).toBe(true)
  expect(
    expectedTargets.some((target) => target.ident.includes('node:os'))
  ).toBe(true)
  for (const target of expectedTargets) {
    expect(allAsyncDependencies.has(target.ident)).toBe(true)
    expect(
      asyncGroups.some((group) => group.trigger_module_ident === target.ident)
    ).toBe(true)
  }
}
