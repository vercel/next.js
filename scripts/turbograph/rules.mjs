import fs from 'node:fs'
import path from 'node:path'

const DYNAMIC_SINK = /^await\s+connection\s*\(/
const STAGE_SINK = /^await\s+(navigation|prefetch|prefetchStage)\s*\(/
const SESSION_SINK = /^await\s+(cookies|headers|draftMode)\s*\(/
const SEARCH_PARAMS_SINK = /^await\s+searchParams\b/
const PARAMS_SINK = /^await\s+params\b/

function readSource(projectDir, modPath) {
  const full = path.join(projectDir, modPath.replace(/^\//, ''))
  try {
    return fs.readFileSync(full, 'utf8')
  } catch {
    return ''
  }
}

function projectEnablesCacheComponents(projectDir) {
  for (const name of ['next.config.ts', 'next.config.mts', 'next.config.mjs', 'next.config.js']) {
    const full = path.join(projectDir, name)
    if (!fs.existsSync(full)) continue
    const src = fs.readFileSync(full, 'utf8')
    if (/\b(?:cacheComponents|dynamicIO|ppr)\s*:\s*(?:true|['"]incremental['"])/.test(src)) {
      return true
    }
  }
  return false
}

function ancestorLayoutSources(projectDir, modPath) {
  const appRel = modPath.replace(/^\//, '')
  const parts = path.dirname(appRel).split(path.sep)
  const sources = []
  for (let i = 1; i <= parts.length; i++) {
    const dir = path.join(projectDir, ...parts.slice(0, i))
    for (const name of ['layout.tsx', 'layout.ts', 'layout.jsx', 'layout.js']) {
      const f = path.join(dir, name)
      if (fs.existsSync(f)) sources.push(fs.readFileSync(f, 'utf8'))
    }
  }
  return sources
}

function isOptedOut(src) {
  return (
    /export\s+const\s+(?:unstable_)?instant\s*(?::[^=]+)?=\s*(?:false|\{\s*level:\s*['"]disabled['"]\s*\})/.test(
      src
    ) || /unstable_disable(?:Build|Dev)?Validation\s*:\s*true/.test(src)
  )
}

function getSegmentMeta(projectDir, modPath) {
  const src = readSource(projectDir, modPath)
  const layouts = ancestorLayoutSources(projectDir, modPath)
  const dir = path.dirname(path.join(projectDir, modPath.replace(/^\//, '')))
  const hasLoading = ['loading.tsx', 'loading.ts', 'loading.jsx', 'loading.js'].some((f) =>
    fs.existsSync(path.join(dir, f))
  )
  const optedOut = isOptedOut(src) || layouts.some(isOptedOut)
  const hasPartialPrefetch =
    /export\s+const\s+prefetch\s*(?::[^=]+)?=\s*['"]partial['"]/.test(src) ||
    layouts.some((l) => /export\s+const\s+prefetch\s*(?::[^=]+)?=\s*['"]partial['"]/.test(l))
  const hasSamples =
    /unstable_samples\s*:/.test(src) || layouts.some((l) => /unstable_samples\s*:/.test(l))
  const hasCookieSamples =
    /unstable_samples\s*:\s*\[[\s\S]*?\bcookies\b/.test(src) ||
    layouts.some((l) => /unstable_samples\s*:\s*\[[\s\S]*?\bcookies\b/.test(l))
  const hasInstantExport =
    /export\s+const\s+(?:unstable_)?instant\b/.test(src) ||
    layouts.some((l) => /export\s+const\s+(?:unstable_)?instant\b/.test(l))
  const hasGsp = /export\s+(?:async\s+)?function\s+generateStaticParams/.test(src)
  const emptyGsp =
    hasGsp && /generateStaticParams\s*\([^)]*\)\s*\{\s*return\s*\[\s*\]\s*;?\s*\}/.test(src)

  return {
    src,
    hasLoading,
    optedOut,
    hasPartialPrefetch,
    hasSamples,
    hasCookieSamples,
    hasInstantExport,
    hasGsp,
    emptyGsp,
  }
}

function isSuspenseNode(node) {
  if (!node) return false
  if (node.kind === 'suspense' || node.kind === 'loading') return true
  if (node.kind === 'opaque' && /<Suspense\b/.test(node.label || '')) return true
  return false
}

function moduleFromSite(site) {
  if (!site) return ''
  const idx = site.indexOf(':')
  return idx === -1 ? site : site.slice(0, idx)
}

/**
 * Holistic Next.js Cache Components & PPR primitive rules built on Turbograph's
 * `traps` graph lens.
 *
 * 1. `next/no-unguarded-segment-sink` (error):
 *    The `<Suspense>` / `loading.tsx` boundary-cut dual of `flow/no-unguarded-sink`.
 *    Every dynamic, stage, session, or URL sink inside a non-opted-out App Router
 *    segment (`page` or `layout`) must be cut by a boundary local to that segment,
 *    not merely an ancestor layout's `<Suspense>`.
 *
 * 2. `next/no-coupled-shell-await` (warn):
 *    Surfaces Turbograph's own `traps` shell-coupling proofs: `Promise.all([...])`
 *    where disjoint sibling components wait on every slot, and layout `await`s that
 *    hold `{children}` behind dynamic or uncached work.
 */
export function createNextRules(defineRule, projectDir, options = {}) {
  const assumeCacheComponents = Boolean(options.assumeCacheComponents)
  const cacheComponentsEnabled =
    assumeCacheComponents || projectEnablesCacheComponents(projectDir)

  const unguardedSegmentSink = defineRule({
    id: 'next/no-unguarded-segment-sink',
    severity: 'error',
    summary:
      'A dynamic, stage, or request sink in a route segment has no segment-local <Suspense> or loading.tsx boundary.',
    requires: ['next'],
    run(graph, report) {
      const seen = new Set()
      const routes = graph.routes()?.results ?? []

      for (const r of routes) {
        if (r.kind !== 'page') continue
        const traps = graph.traps(r.route)
        if (!traps?.results?.length) continue

        const pageMod = r.module
        const pageMeta = getSegmentMeta(projectDir, pageMod)
        if (!cacheComponentsEnabled && !pageMeta.hasInstantExport) continue
        if (pageMeta.optedOut) continue

        // Walk the placed trap tree. Track the currently active segment (layout or page)
        // and whether a <Suspense> (or loading.tsx for pages) has been entered AFTER
        // entering that segment.
        function walk(nodes, segKind, segMod, guardedInSeg) {
          let curKind = segKind
          let curMod = segMod
          let curGuarded = guardedInSeg

          for (const node of nodes) {
            const label = node.label || ''
            const siteMod = moduleFromSite(node.site)

            if (label.startsWith('page ') && siteMod === pageMod) {
              curKind = 'page'
              curMod = pageMod
              curGuarded = pageMeta.hasLoading
            } else if (label.startsWith('layout ') && siteMod) {
              const layoutMeta = getSegmentMeta(projectDir, siteMod)
              // Only enforce segment-local Suspense on layouts that opt into instant
              // validation or are inside the route's own segment (not a root layout
              // whose <Suspense> wraps <html>).
              curKind = layoutMeta.optedOut ? null : 'layout'
              curMod = siteMod
              curGuarded = false
            }

            const nodeGuarded = curGuarded || (curKind !== null && isSuspenseNode(node))

            if (curKind === 'page' && !nodeGuarded && node.site) {
              let sinkKind = null
              if (DYNAMIC_SINK.test(label)) {
                sinkKind = 'dynamic'
              } else if (STAGE_SINK.test(label)) {
                if (pageMeta.hasPartialPrefetch) sinkKind = 'stage'
              } else if (SESSION_SINK.test(label)) {
                if (!pageMeta.hasPartialPrefetch && !pageMeta.hasCookieSamples) {
                  sinkKind = 'session'
                }
              } else if (SEARCH_PARAMS_SINK.test(label)) {
                if (!pageMeta.hasSamples || pageMeta.hasCookieSamples) {
                  sinkKind = 'searchParams'
                }
              } else if (PARAMS_SINK.test(label)) {
                if ((!pageMeta.hasGsp || pageMeta.emptyGsp) && (!pageMeta.hasSamples || pageMeta.hasCookieSamples)) {
                  sinkKind = 'params'
                }
              }

              if (sinkKind) {
                const key = `${r.route}|${node.site}|${label}`
                if (!seen.has(key)) {
                  seen.add(key)
                  report({
                    at: node.site,
                    subject: `${curMod}#default`,
                    message: `${label} in ${r.route} has no segment-local <Suspense> or loading.tsx boundary`,
                    anchor: `${sinkKind}:${node.site}`,
                  })
                }
              }
            } else if (curKind === 'layout' && !nodeGuarded && node.site && DYNAMIC_SINK.test(label)) {
              const layoutMeta = getSegmentMeta(projectDir, curMod)
              if (!layoutMeta.optedOut && layoutMeta.hasInstantExport) {
                const key = `layout|${curMod}|${node.site}|${label}`
                if (!seen.has(key)) {
                  seen.add(key)
                  report({
                    at: node.site,
                    subject: `${curMod}#default`,
                    message: `${label} in layout ${curMod} has no <Suspense> boundary inside the layout`,
                    anchor: `layout-dynamic:${node.site}`,
                  })
                }
              }
            }

            if (node.children?.length) {
              walk(node.children, curKind, curMod, nodeGuarded)
            }
          }
        }

        for (const root of traps.results) {
          if (root.children?.length) walk(root.children, null, '', false)
        }
      }
    },
  })

  const coupledShellAwait = defineRule({
    id: 'next/no-coupled-shell-await',
    severity: 'warn',
    summary:
      'An async Server Component couples independent sibling slots in Promise.all or blocks {children} in a layout.',
    requires: ['next'],
    run(graph, report) {
      const seen = new Set()
      const routes = graph.routes()?.results ?? []

      for (const r of routes) {
        if (r.kind !== 'page') continue
        const traps = graph.traps(r.route)
        if (!traps?.results?.length) continue

        function walk(nodes) {
          for (const node of nodes) {
            const label = node.label || ''
            const note = node.note || ''
            if (node.site) {
              if (label.startsWith('await all(') && note.includes('each slot waits for every field')) {
                const key = `all|${node.site}`
                if (!seen.has(key)) {
                  seen.add(key)
                  report({
                    at: node.site,
                    subject: `${r.module}#default`,
                    message: `${label} couples independent sibling slots (${note})`,
                    anchor: `all:${node.site}`,
                  })
                }
              } else if (note.includes('slack: holds {children}')) {
                const key = `layout|${node.site}`
                if (!seen.has(key)) {
                  seen.add(key)
                  report({
                    at: node.site,
                    subject: `${moduleFromSite(node.site)}#default`,
                    message: `${label} in layout blocks {children} (${note})`,
                    anchor: `layout:${node.site}`,
                  })
                }
              }
            }
            if (node.children?.length) walk(node.children)
          }
        }

        for (const root of traps.results) {
          if (root.children?.length) walk(root.children)
        }
      }
    },
  })

  return [unguardedSegmentSink, coupledShellAwait]
}
