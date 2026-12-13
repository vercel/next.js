#!/usr/bin/env node
/**
 * Run the shared Turbograph ruleset against a Next.js app directory,
 * `test/e2e/app-dir/instant-validation`, or all `evals/evals/agent-*` apps.
 *
 * Usage:
 *   node scripts/turbograph/check.mjs <app-dir> [--assume-cache-components] [--json]
 *   node scripts/turbograph/check.mjs --instant-validation [--json]
 *   node scripts/turbograph/check.mjs --all-evals [--assume-cache-components] [--json]
 *
 * Env overrides:
 *   TURBOGRAPH_SDK        Path to @vercel/turbograph/sdk/index.mjs
 *   TURBOGRAPH_TS_LIBDIR  Path to TypeScript lib directory
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createNextRules } from './rules.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')
const configPath = path.join(repoRoot, 'turbograph.config.json')
const sharedConfigObj = JSON.parse(fs.readFileSync(configPath, 'utf8'))

async function loadSdk() {
  if (process.env.TURBOGRAPH_SDK) {
    return import(pathToFileURL(process.env.TURBOGRAPH_SDK).href)
  }
  return import('@vercel/turbograph')
}

function parseArgs(argv) {
  const opts = {
    targets: [],
    allEvals: false,
    instantValidation: false,
    assumeCacheComponents: false,
    json: false,
  }
  for (const arg of argv) {
    if (arg === '--all-evals') opts.allEvals = true
    else if (arg === '--instant-validation') opts.instantValidation = true
    else if (arg === '--assume-cache-components') opts.assumeCacheComponents = true
    else if (arg === '--json') opts.json = true
    else if (!arg.startsWith('-')) opts.targets.push(arg)
  }
  return opts
}

function loadMergedConfig(projectDir) {
  const localPath = path.join(projectDir, 'turbograph.config.json')
  if (!fs.existsSync(localPath)) {
    return JSON.stringify(sharedConfigObj)
  }
  const localObj = JSON.parse(fs.readFileSync(localPath, 'utf8'))
  const merged = {
    ...sharedConfigObj,
    ...localObj,
    rules: {
      ...(sharedConfigObj.rules || {}),
      ...(localObj.rules || {}),
    },
  }
  if (sharedConfigObj.families || localObj.families) {
    merged.families = {
      ...(sharedConfigObj.families || {}),
      ...(localObj.families || {}),
    }
  }
  return JSON.stringify(merged)
}

function runOnProject(sdk, projectDir, opts) {
  const config = loadMergedConfig(projectDir)
  const hasNodeModules = fs.existsSync(path.join(projectDir, 'node_modules', 'next'))
  const graph = sdk.openGraph(projectDir, {
    allowMissingDeps: !hasNodeModules,
    config,
    libdir: process.env.TURBOGRAPH_TS_LIBDIR || undefined,
    noCache: true,
  })
  const customRules = createNextRules(sdk.defineRule, projectDir, {
    assumeCacheComponents: opts.assumeCacheComponents,
  })
  const result = graph.check({
    config,
    customRules,
  })
  return {
    project: path.relative(repoRoot, projectDir) || '.',
    summary: result.summary,
    diagnostics: result.diagnostics,
  }
}

const opts = parseArgs(process.argv.slice(2))
const sdk = await loadSdk()

let dirs = []
if (opts.instantValidation) {
  dirs.push(path.join(repoRoot, 'test/e2e/app-dir/instant-validation'))
}
if (opts.allEvals) {
  const evalsRoot = path.join(repoRoot, 'evals/evals')
  for (const name of fs.readdirSync(evalsRoot).sort()) {
    const dir = path.join(evalsRoot, name)
    if (name.startsWith('agent-') && fs.existsSync(path.join(dir, 'app'))) {
      dirs.push(dir)
    }
  }
}
for (const t of opts.targets) {
  dirs.push(path.resolve(process.cwd(), t))
}
if (dirs.length === 0) {
  console.error('Usage: node scripts/turbograph/check.mjs <app-dir> | --instant-validation | --all-evals')
  process.exit(2)
}

const reports = []
let totalErrors = 0
let totalWarnings = 0

for (const dir of dirs) {
  const report = runOnProject(sdk, dir, opts)
  reports.push(report)
  totalErrors += report.summary.errors
  totalWarnings += report.summary.warnings
}

if (opts.json) {
  console.log(JSON.stringify({ totalErrors, totalWarnings, reports }, null, 2))
} else {
  for (const r of reports) {
    if (r.diagnostics.length === 0) continue
    console.log(`\n${r.project} (${r.summary.errors} errors, ${r.summary.warnings} warnings)`)
    for (const d of r.diagnostics) {
      console.log(`  [${d.severity}] ${d.ruleId}  ${d.location.file}:${d.location.line}:${d.location.column}  ${d.message}`)
    }
  }
  console.log(`\nTotal: ${totalErrors} errors, ${totalWarnings} warnings across ${reports.length} project(s)`)
}

process.exit(totalErrors > 0 ? 1 : 0)
