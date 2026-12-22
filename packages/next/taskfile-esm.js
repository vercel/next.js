const fs = require('node:fs/promises')
const path = require('node:path')
const { nodeFileTrace, resolve } = require('@vercel/nft')

// Building the precompiled runtimes needs a complete ESM tree. Installed
// apps only need the part the bundlers can enter directly (including entries
// created by aliases and loaders), plus its transitive dependencies.
module.exports = async function pruneBuildOnlyModules() {
  const base = path.join(__dirname, 'dist/esm')
  const files = await fs.readdir(base, { recursive: true })
  const modules = files.filter((file) => file.endsWith('.js'))
  const roots = new Set(await fs.readdir(base))
  const entryPrefixes = [
    'api/',
    'build/polyfills/',
    'build/templates/',
    'build/webpack/alias/',
    'build/webpack/loaders/metadata/',
    'build/webpack/loaders/next-flight-loader/',
    'build/webpack/loaders/instrumentation-',
    'client/app-dir/',
    'client/components/',
    'client/compat/',
    'client/legacy/',
    'client/request/',
    'client/web-vitals.js',
    'lib/combine-instrumentation.js',
    'lib/import-next-warning.js',
    'lib/metadata/',
    'next-devtools/',
    'pages/',
    'server/after/',
    'server/app-render/',
    'server/og/',
    'server/request/',
    'server/route-modules/',
    'server/use-cache/',
    'server/web/',
    'shared/',
  ]
  const entries = modules.filter((file) => {
    const name = file.split(path.sep).join('/')
    return (
      name.endsWith('.external.js') ||
      entryPrefixes.some((dir) => name.startsWith(dir))
    )
  })
  const { fileList, warnings } = await nodeFileTrace(
    entries.map((file) => path.join(base, file)),
    {
      base,
      processCwd: base,
      mixedModules: true,
      analysis: false,
      async resolve(request, parent, job, cjs) {
        // Mirror the edge aliases, without tracing npm dependencies, native
        // bindings or Node-only branches that aren't built under dist/esm.
        let target
        if (request.startsWith('.')) {
          target = path.resolve(path.dirname(parent), request)
        } else if (request.startsWith('next/dist/')) {
          target = path.join(base, request.slice('next/dist/'.length))
        } else {
          return []
        }
        if (!roots.has(path.relative(base, target).split(path.sep)[0])) {
          return []
        }
        return resolve(target, parent, job, cjs)
      },
    }
  )
  if (warnings.size > 0) {
    throw new AggregateError(
      warnings,
      'Failed to trace the published Next.js ESM graph'
    )
  }
  for (const file of modules) {
    if (!fileList.has(file)) {
      await fs.unlink(path.join(base, file))
      await fs.unlink(path.join(base, file + '.map'))
    }
  }
}
