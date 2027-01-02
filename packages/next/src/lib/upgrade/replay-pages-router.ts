// Shipped beside check-pages-router.cjs. Only the optional browser cases
// resolve a dependency from the project; HTTP replay needs just Node.
import { createHash } from 'crypto'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { join } from 'path'
import { createInterface } from 'readline'
import { setTimeout as delay } from 'timers/promises'
import type { BrowserContext, Page, Route } from '@playwright/test'
import type { PrerenderManifest } from '../../build'
import type { PagesRouterInventory } from './pages-router'

type Step = { selector: string } & (
  | { click: string }
  | { action: 'back' | 'forward' | 'reload' }
)

const revisionOutcomes = [
  'changed',
  'unchanged',
  'published',
  'deleted',
] as const

type Freshness = {
  settleMs: number
  targets: {
    path: string
    selector: string
    expect: (typeof revisionOutcomes)[number]
  }[]
}

type Plan = {
  exceptions?: Record<string, 'retained' | 'endpoint'>
  sameRouter?: string[][]
  notFoundPath?: string
  freshness?: Freshness
  paths: Record<string, string[]>
  previewPaths?: string[]
  allowReadOnlyPosts?: string[]
  browser: {
    path: string
    selector: string | null
    hydratedSelector?: string
    locale?: string
    steps?: Step[]
  }[]
}
type Probe = {
  route: string
  path: string
  localePrefix?: string
  language?: string
  cookie?: string
  negative?: boolean
  preview?: boolean
}
type Observation = Record<string, string | number | null>
type Baseline = {
  plan: string
  buildId: string
  settings: {
    output: string
    assetPrefix: string
    partialPrefetching?: boolean
  }
  observations: Observation[]
  emptyShells: string[]
  autoStaticRoutes?: string[]
  fallbackTrueRoutes?: string[]
  nonHtmlRoutes?: string[]
}

function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function localPath(path: string) {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    /^\/\/|[\\#\s\p{Cc}]/u.test(path)
  ) {
    throw new Error(
      'Use local paths starting with a single slash in requests.json.'
    )
  }
  const url = new URL(path, 'http://127.0.0.1')
  if (url.pathname !== path.split('?')[0])
    throw new Error('Use normalized, URL-encoded paths in requests.json.')
  return url.pathname
}

function probesFor(
  inventory: PagesRouterInventory,
  plan: Plan,
  distDir: string,
  baseline: boolean
) {
  const { i18n } = inventory
  const probes: Probe[] = []
  if (plan.previewPaths !== undefined && !Array.isArray(plan.previewPaths))
    throw new Error('Use an array of reviewed paths for previewPaths.')
  const previews = new Set(plan.previewPaths)
  // Pages locale matching is case-insensitive. A case-sensitive [lang]
  // allowlist can serve every canonical URL while dropping existing aliases.
  // On large-locale apps (>6 locales), test every locale + case variant on the
  // first Pages route and a representative subset on remaining routes so
  // multi-dozen-locale apps don't explode into 10,000+ probes.
  function expandLocaleVariants(list: readonly string[]) {
    const out = new Set<string>()
    for (const locale of list) {
      out.add(locale)
      out.add(locale.toLowerCase())
      out.add(locale.toUpperCase())
    }
    return [...out]
  }
  const allLocales = i18n?.locales ?? []
  const allPrefixes = expandLocaleVariants(allLocales)
  const sampledLocales: string[] = []
  if (allLocales.length <= 6) {
    sampledLocales.push(...allLocales)
  } else {
    const seen = new Set<string>()
    const pick = (locale: string | undefined) => {
      if (locale && !seen.has(locale)) {
        seen.add(locale)
        sampledLocales.push(locale)
      }
    }
    pick(i18n?.defaultLocale)
    const others = allLocales.filter((locale) => locale !== i18n?.defaultLocale)
    pick(others[0])
    pick(others.find((locale) => locale.includes('-') || /[A-Z]/.test(locale)))
    pick(others[Math.floor(others.length / 2)])
    pick(others[others.length - 1])
  }
  const sampledPrefixes = expandLocaleVariants(sampledLocales)
  // A slash redirect can hide a broken destination. Probe both variants
  // without following redirects, preserving repeated query parameters.
  function add(
    route: string,
    path: string,
    variant?: Pick<
      Probe,
      'localePrefix' | 'language' | 'cookie' | 'negative' | 'preview'
    >
  ) {
    const pathname = localPath(path)
    probes.push({ route, path, ...variant })
    if (pathname !== '/' || inventory.basePath) {
      const alternate = pathname.endsWith('/')
        ? pathname.slice(0, -1)
        : pathname + '/'
      probes.push({
        route,
        path: alternate + path.slice(pathname.length),
        ...variant,
      })
    }
  }
  let routes:
    | {
        dynamicRoutes: { page: string; regex: string }[]
        staticRoutes: { page: string }[]
      }
    | undefined
  // The flag affects existing App UI as well. Never treat an extra plan key
  // as permission to probe API routes, handlers or an unknown URL.
  const siblings = new Set(inventory.appPages)
  const routesToCheck = new Set(inventory.pages.map(({ route }) => route))
  for (const key of Object.keys(plan.paths)) {
    if (siblings.has(key)) routesToCheck.add(key)
    else if (!routesToCheck.has(key))
      throw new Error(`Unknown UI route in paths: ${key}.`)
  }
  let checkedFullLocales = false
  for (const route of routesToCheck) {
    const paths = plan.paths[route]
    if (!Array.isArray(paths) || !paths.length)
      throw new Error(`Add a concrete path for ${route} in requests.json.`)
    const routePrefixes =
      !siblings.has(route) && !checkedFullLocales
        ? allPrefixes
        : sampledPrefixes
    if (!siblings.has(route)) checkedFullLocales = true
    for (const path of paths) {
      const pathname = localPath(path)
      if (baseline) {
        // Match concrete samples against the *original* build, not the new
        // router, which may use rewrites or different parameter names.
        if (route.includes('[')) {
          routes ??= JSON.parse(
            readFileSync(join(distDir, 'routes-manifest.json'), 'utf8')
          )
          const match = routes?.dynamicRoutes.find((entry) =>
            new RegExp(entry.regex).test(pathname)
          )
          if (
            match?.page !== route ||
            pathname.includes('[') ||
            routes?.staticRoutes.some(
              ({ page }) => page === (pathname.replace(/\/$/, '') || '/')
            )
          )
            throw new Error(`Invalid sample for ${route}.`)
        } else if (
          (pathname.replace(/\/$/, '') || '/') !==
          route.split('/').map(encodeURIComponent).join('/')
        ) {
          throw new Error(`Invalid sample for ${route}.`)
        }
      }
      add(route, path)
      // Link previews can take a different rendering path. Only repeat URLs
      // the agent already reviewed for normal GETs, never arbitrary headers.
      if (previews.delete(path)) add(route, path, { preview: true })
      if (siblings.has(route)) continue
      for (const locale of routePrefixes) {
        const suffix = pathname === '/' ? path.slice(1) : path
        add(route, `/${locale}${suffix}`, { localePrefix: locale })
      }
    }
  }
  if (previews.size)
    throw new Error('Each previewPaths entry must also appear in paths.')
  if (i18n) {
    // Check real behavior even when automatic detection was disabled. An
    // App migration must not silently introduce redirects either.
    const negotiationLocales =
      i18n.locales.length <= 6 ? i18n.locales : sampledLocales
    for (const [i, language] of negotiationLocales.entries()) {
      add('/', '/', { language })
      const cookie = negotiationLocales[(i + 1) % negotiationLocales.length]
      if (cookie !== language) add('/', '/', { language, cookie })
    }
    add('/', '/__next_upgrade_unknown_locale__', { negative: true })
  }
  // Never invent a URL for an application's catch-all or custom 404.
  if (plan.notFoundPath !== undefined) {
    localPath(plan.notFoundPath)
    probes.push({ route: '/404', path: plan.notFoundPath, negative: true })
  } else if (inventory.special?.some(({ route }) => route === '/404')) {
    throw new Error(
      'Set notFoundPath to a reviewed missing URL for the custom 404.'
    )
  }
  if (plan.freshness !== undefined) {
    const { settleMs, targets } = plan.freshness
    if (
      Object.keys(plan.freshness).length !== 2 ||
      !Number.isInteger(settleMs) ||
      settleMs < 1 ||
      settleMs > 60000 ||
      !Array.isArray(targets) ||
      targets.length > 8 ||
      !targets.some((target) => target.expect !== 'unchanged')
    ) {
      throw new Error(
        'Freshness needs 1–8 targets, at least one changed revision and a settleMs interval of 1–60000.'
      )
    }
    const paths = new Set<string>()
    for (const target of targets) {
      localPath(target.path)
      if (
        paths.has(target.path) ||
        typeof target.selector !== 'string' ||
        !target.selector.trim() ||
        !revisionOutcomes.includes(target.expect) ||
        Object.keys(target).length !== 3
      ) {
        throw new Error(
          'Each freshness target needs a unique path, a selector and an expectation: changed, unchanged, published or deleted.'
        )
      }
      paths.add(target.path)
    }
  }
  for (const item of plan.browser) {
    if (
      Object.keys(item).some(
        (key) =>
          !['path', 'selector', 'hydratedSelector', 'locale', 'steps'].includes(
            key
          )
      )
    ) {
      throw new Error(
        'Unknown browser case option. Use path, selector, hydratedSelector, locale and steps.'
      )
    }
    localPath(item.path)
    if (
      item.locale !== undefined &&
      (typeof item.locale !== 'string' ||
        !Intl.getCanonicalLocales(item.locale).length)
    )
      throw new Error('Provide a valid browser locale.')
    if (
      (item.selector === null
        ? typeof item.hydratedSelector !== 'string' ||
          !item.hydratedSelector.trim()
        : typeof item.selector !== 'string' || !item.selector.trim()) ||
      (item.hydratedSelector !== undefined &&
        (typeof item.hydratedSelector !== 'string' ||
          !item.hydratedSelector.trim()))
    )
      throw new Error('Provide a stable browser selector.')
    if (item.steps !== undefined && !Array.isArray(item.steps))
      throw new Error('Browser steps must be an array.')
    for (const step of item.steps ?? []) {
      if (
        typeof step.selector !== 'string' ||
        !step.selector.trim() ||
        Object.keys(step).length !== 2 ||
        ('click' in step
          ? typeof step.click !== 'string' || !step.click.trim()
          : !['back', 'forward', 'reload'].includes(step.action))
      )
        throw new Error(
          'Each browser step needs a result selector and one click, back, forward or reload action.'
        )
    }
  }
  return probes
}

async function get(
  origin: string,
  path: string,
  headers: Record<string, string> = {}
) {
  localPath(path)
  const response = await fetch(origin + path, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  })
  // Never persist response bodies. Bound memory even for streamed responses.
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > 8 * 1024 * 1024) {
      await reader.cancel()
      throw new Error('Response exceeds the 8 MiB replay limit.')
    }
    chunks.push(value)
  }
  return { response, body: Buffer.concat(chunks) }
}

// Allow optional whitespace between directives. Preserve quoted values,
// order and duplicates rather than guessing at their semantics.
function cachePolicy(response: Response) {
  const value = response.headers.get('cache-control')
  if (!value || value.includes('"')) return value
  return value
    .split(',')
    .map((part) => part.trim())
    .join(', ')
}

const PRIVATE_NO_STORE =
  'private, no-cache, no-store, max-age=0, must-revalidate'
const SHARED_CACHE_RE = /^s-maxage=[1-9]\d*(?:, stale-while-revalidate=\d+)?$/
const NOINDEX_HASH = fingerprint('noindex')
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function normalizeCsp(value: string | null) {
  if (!value) return null
  return fingerprint(
    value
      .replace(/'nonce-[^']+'/gi, "'nonce-<redacted>'")
      .replace(/\s+/g, ' ')
      .trim()
  )
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  hellip: '\u2026',
  laquo: '\u00AB',
  raquo: '\u00BB',
  bull: '\u2022',
  middot: '\u00B7',
  times: '\u00D7',
  divide: '\u00F7',
}

function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) return value
  return value.replace(
    /&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z][a-z0-9]*));/gi,
    (
      match,
      hex: string | undefined,
      dec: string | undefined,
      named?: string
    ) => {
      if (hex !== undefined || dec !== undefined) {
        const code =
          hex !== undefined
            ? Number.parseInt(hex, 16)
            : Number.parseInt(dec!, 10)
        if (
          !Number.isFinite(code) ||
          code <= 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return '\uFFFD'
        }
        return String.fromCodePoint(code)
      }
      if (named !== undefined) {
        const resolved =
          HTML_ENTITIES[named] ?? HTML_ENTITIES[named.toLowerCase()]
        if (resolved !== undefined) return resolved
      }
      return match
    }
  )
}

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])
const RAW_TEXT_TAGS = new Set(['script', 'style'])
const RCDATA_TAGS = new Set(['title', 'textarea'])
const P_CLOSING_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
])

function isAsciiSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

type AttrOp = '' | '=' | '~=' | '|=' | '^=' | '$=' | '*='
type AttrSelector = {
  name: string
  op: AttrOp
  value: string
  caseInsensitive: boolean
}
type RelativeSelector = {
  combinator: ' ' | '>' | '+' | '~'
  parts: ComplexSelector
}
type PseudoSelector =
  | {
      kind:
        | 'first-child'
        | 'last-child'
        | 'only-child'
        | 'first-of-type'
        | 'last-of-type'
        | 'empty'
        | 'root'
    }
  | { kind: 'nth-child' | 'nth-of-type'; a: number; b: number }
  | { kind: 'not' | 'is' | 'where'; list: SelectorList }
  | { kind: 'has'; list: RelativeSelector[] }
type CompoundSelector = {
  tag: string | null
  ids: string[]
  classes: string[]
  attrs: AttrSelector[]
  pseudos: PseudoSelector[]
}
type ComplexSelectorPart = {
  combinator: ' ' | '>' | '+' | '~' | null
  compound: CompoundSelector
}
type ComplexSelector = ComplexSelectorPart[]
type SelectorList = ComplexSelector[]

function parseAnPlusB(raw: string): { a: number; b: number } {
  const s = raw.replace(/\s+/g, '').toLowerCase()
  if (s === 'odd') return { a: 2, b: 1 }
  if (s === 'even') return { a: 2, b: 0 }
  const nIdx = s.indexOf('n')
  if (nIdx === -1) {
    const b = Number.parseInt(s, 10)
    if (!/^[+-]?\d+$/.test(s) || Number.isNaN(b)) {
      throw new Error(`Invalid :nth selector argument: ${raw}`)
    }
    return { a: 0, b }
  }
  const aPart = s.slice(0, nIdx)
  const bPart = s.slice(nIdx + 1)
  let a: number
  if (aPart === '' || aPart === '+') a = 1
  else if (aPart === '-') a = -1
  else if (/^[+-]?\d+$/.test(aPart)) a = Number.parseInt(aPart, 10)
  else throw new Error(`Invalid :nth selector argument: ${raw}`)
  let b = 0
  if (bPart !== '') {
    if (!/^[+-]\d+$/.test(bPart)) {
      throw new Error(`Invalid :nth selector argument: ${raw}`)
    }
    b = Number.parseInt(bPart, 10)
  }
  return { a, b }
}

function matchesAnPlusB(index1Based: number, a: number, b: number): boolean {
  if (a === 0) return index1Based === b
  const diff = index1Based - b
  return diff % a === 0 && diff / a >= 0
}

function parseSelectorList(input: string): SelectorList {
  let pos = 0
  const len = input.length

  function skipWs() {
    while (pos < len && isAsciiSpace(input.charCodeAt(pos))) pos++
  }

  function readIdent(): string {
    let out = ''
    while (pos < len) {
      const ch = input[pos]
      if (ch === '\\' && pos + 1 < len) {
        pos++
        out += input[pos++]
        continue
      }
      const code = input.charCodeAt(pos)
      if (
        isAsciiAlpha(code) ||
        (code >= 48 && code <= 57) ||
        code === 45 ||
        code === 95 ||
        code >= 0x80
      ) {
        out += ch
        pos++
      } else {
        break
      }
    }
    return out
  }

  function readQuotedString(): string {
    const quote = input[pos++]
    let out = ''
    while (pos < len) {
      const ch = input[pos++]
      if (ch === '\\' && pos < len) {
        out += input[pos++]
      } else if (ch === quote) {
        return out
      } else {
        out += ch
      }
    }
    throw new Error(`Unterminated string in CSS selector: ${input}`)
  }

  function readBalancedParens(): string {
    if (input[pos] !== '(') {
      throw new Error(`Expected '(' in CSS selector: ${input}`)
    }
    pos++
    const start = pos
    let depth = 1
    while (pos < len && depth > 0) {
      const ch = input[pos]
      if (ch === '"' || ch === "'") {
        readQuotedString()
        continue
      }
      if (ch === '\\' && pos + 1 < len) {
        pos += 2
        continue
      }
      if (ch === '(') depth++
      else if (ch === ')') depth--
      pos++
    }
    if (depth !== 0) {
      throw new Error(`Unclosed '(' in CSS selector: ${input}`)
    }
    return input.slice(start, pos - 1)
  }

  function readAttr(): AttrSelector {
    pos++ // '['
    skipWs()
    const name = readIdent().toLowerCase()
    if (!name) {
      throw new Error(`Expected attribute name in CSS selector: ${input}`)
    }
    skipWs()
    if (input[pos] === ']') {
      pos++
      return { name, op: '', value: '', caseInsensitive: false }
    }
    let op: AttrOp = ''
    const ch = input[pos]
    if (ch === '=') {
      op = '='
      pos++
    } else if (
      (ch === '~' || ch === '|' || ch === '^' || ch === '$' || ch === '*') &&
      input[pos + 1] === '='
    ) {
      op = `${ch}=` as AttrOp
      pos += 2
    } else {
      throw new Error(`Invalid attribute operator in CSS selector: ${input}`)
    }
    skipWs()
    let value: string
    if (input[pos] === '"' || input[pos] === "'") {
      value = readQuotedString()
    } else {
      const start = pos
      while (
        pos < len &&
        !isAsciiSpace(input.charCodeAt(pos)) &&
        input[pos] !== ']'
      ) {
        pos++
      }
      value = input.slice(start, pos)
    }
    skipWs()
    let caseInsensitive = false
    if (
      (input[pos] === 'i' || input[pos] === 'I') &&
      (input[pos + 1] === ']' || isAsciiSpace(input.charCodeAt(pos + 1)))
    ) {
      caseInsensitive = true
      pos++
      skipWs()
    } else if (
      (input[pos] === 's' || input[pos] === 'S') &&
      (input[pos + 1] === ']' || isAsciiSpace(input.charCodeAt(pos + 1)))
    ) {
      pos++
      skipWs()
    }
    if (input[pos] !== ']') {
      throw new Error(`Expected ']' in CSS selector: ${input}`)
    }
    pos++
    return { name, op, value, caseInsensitive }
  }

  function readPseudo(): PseudoSelector {
    pos++ // ':'
    if (input[pos] === ':') {
      throw new Error(
        `Pseudo-elements are not supported in CSS selector: ${input}`
      )
    }
    const name = readIdent().toLowerCase()
    if (
      name === 'first-child' ||
      name === 'last-child' ||
      name === 'only-child' ||
      name === 'first-of-type' ||
      name === 'last-of-type' ||
      name === 'empty' ||
      name === 'root'
    ) {
      return { kind: name }
    }
    if (name === 'nth-child' || name === 'nth-of-type') {
      const arg = readBalancedParens()
      const { a, b } = parseAnPlusB(arg)
      return { kind: name, a, b }
    }
    if (name === 'not' || name === 'is' || name === 'where') {
      const arg = readBalancedParens()
      return { kind: name, list: parseSelectorList(arg) }
    }
    if (name === 'has') {
      const arg = readBalancedParens()
      return { kind: 'has', list: parseRelativeSelectorList(arg) }
    }
    throw new Error(
      `Unsupported pseudo-class :${name} in CSS selector: ${input}`
    )
  }

  function readCompound(): CompoundSelector {
    const compound: CompoundSelector = {
      tag: null,
      ids: [],
      classes: [],
      attrs: [],
      pseudos: [],
    }
    let matched = false
    if (pos < len && input[pos] === '*') {
      pos++
      matched = true
    } else if (pos < len && isAsciiAlpha(input.charCodeAt(pos))) {
      compound.tag = readIdent().toLowerCase()
      matched = true
    }
    while (pos < len) {
      const ch = input[pos]
      if (ch === '#') {
        pos++
        const id = readIdent()
        if (!id) throw new Error(`Expected id in CSS selector: ${input}`)
        compound.ids.push(id)
        matched = true
      } else if (ch === '.') {
        pos++
        const cls = readIdent()
        if (!cls) throw new Error(`Expected class in CSS selector: ${input}`)
        compound.classes.push(cls)
        matched = true
      } else if (ch === '[') {
        compound.attrs.push(readAttr())
        matched = true
      } else if (ch === ':') {
        compound.pseudos.push(readPseudo())
        matched = true
      } else {
        break
      }
    }
    if (!matched) {
      throw new Error(`Unexpected token in CSS selector: ${input}`)
    }
    return compound
  }

  function readComplex(): ComplexSelector {
    skipWs()
    const parts: ComplexSelector = [
      { combinator: null, compound: readCompound() },
    ]
    while (pos < len) {
      const beforeWs = pos
      skipWs()
      if (pos >= len || input[pos] === ',') break
      let combinator: ' ' | '>' | '+' | '~'
      const ch = input[pos]
      if (ch === '>' || ch === '+' || ch === '~') {
        combinator = ch
        pos++
        skipWs()
      } else if (pos > beforeWs) {
        combinator = ' '
      } else {
        throw new Error(`Unexpected token in CSS selector: ${input}`)
      }
      parts.push({ combinator, compound: readCompound() })
    }
    return parts
  }

  const list: SelectorList = []
  skipWs()
  if (pos >= len) {
    throw new Error('CSS selector cannot be empty.')
  }
  while (pos < len) {
    list.push(readComplex())
    skipWs()
    if (pos < len) {
      if (input[pos] !== ',') {
        throw new Error(`Unexpected token in CSS selector: ${input}`)
      }
      pos++
    }
  }
  return list
}

function parseRelativeSelectorList(input: string): RelativeSelector[] {
  const result: RelativeSelector[] = []
  let depth = 0
  let start = 0
  const chunks: string[] = []
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '"' || ch === "'") {
      const q = ch
      i++
      while (i < input.length && input[i] !== q) {
        if (input[i] === '\\') i++
        i++
      }
      continue
    }
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (ch === ',' && depth === 0) {
      chunks.push(input.slice(start, i))
      start = i + 1
    }
  }
  chunks.push(input.slice(start))
  for (const rawChunk of chunks) {
    const trimmed = rawChunk.trim()
    let combinator: ' ' | '>' | '+' | '~' = ' '
    let rest = trimmed
    if (
      trimmed.startsWith('>') ||
      trimmed.startsWith('+') ||
      trimmed.startsWith('~')
    ) {
      combinator = trimmed[0] as '>' | '+' | '~'
      rest = trimmed.slice(1).trim()
    }
    const parsed = parseSelectorList(rest)
    for (const parts of parsed) {
      result.push({ combinator, parts })
    }
  }
  return result
}

function elementSiblings(node: HtmlNode): HtmlNode[] {
  if (!node.parentNode) return []
  return node.parentNode.childNodes.filter((child) => child.nodeType === 1)
}

function previousElementSibling(node: HtmlNode): HtmlNode | null {
  const parent = node.parentNode
  if (!parent) return null
  const idx = parent.childNodes.indexOf(node)
  for (let i = idx - 1; i >= 0; i--) {
    if (parent.childNodes[i].nodeType === 1) return parent.childNodes[i]
  }
  return null
}

function matchesAttr(node: HtmlNode, attr: AttrSelector): boolean {
  const actual = node.attrs.get(attr.name)
  if (actual === undefined) return false
  if (attr.op === '') return true
  const a = attr.caseInsensitive ? actual.toLowerCase() : actual
  const b = attr.caseInsensitive ? attr.value.toLowerCase() : attr.value
  switch (attr.op) {
    case '=':
      return a === b
    case '~=':
      return b.length > 0 && !/\s/.test(b) && a.split(/\s+/).includes(b)
    case '|=':
      return a === b || a.startsWith(b + '-')
    case '^=':
      return b.length > 0 && a.startsWith(b)
    case '$=':
      return b.length > 0 && a.endsWith(b)
    case '*=':
      return b.length > 0 && a.includes(b)
  }
}

function matchesRelative(anchor: HtmlNode, rel: RelativeSelector): boolean {
  const matchesFrom = (candidate: HtmlNode): boolean =>
    matchesComplex(candidate, rel.parts, rel.parts.length - 1, anchor)
  if (rel.combinator === '>') {
    return anchor.childNodes.some(
      (child) => child.nodeType === 1 && matchesFrom(child)
    )
  }
  if (rel.combinator === '+' || rel.combinator === '~') {
    const parent = anchor.parentNode
    if (!parent) return false
    const idx = parent.childNodes.indexOf(anchor)
    for (let i = idx + 1; i < parent.childNodes.length; i++) {
      const sibling = parent.childNodes[i]
      if (sibling.nodeType !== 1) continue
      if (matchesFrom(sibling)) return true
      if (rel.combinator === '+') return false
    }
    return false
  }
  const stack = [...anchor.childNodes].reverse()
  while (stack.length) {
    const next = stack.pop()!
    if (next.nodeType !== 1) continue
    if (matchesFrom(next)) return true
    for (let i = next.childNodes.length - 1; i >= 0; i--) {
      stack.push(next.childNodes[i])
    }
  }
  return false
}

function matchesCompound(node: HtmlNode, compound: CompoundSelector): boolean {
  if (node.nodeType !== 1) return false
  if (compound.tag !== null && node.tagName !== compound.tag) return false
  if (compound.ids.length) {
    const id = node.attrs.get('id')
    if (id === undefined || compound.ids.some((wanted) => id !== wanted)) {
      return false
    }
  }
  if (compound.classes.length) {
    const cls = node.attrs.get('class')
    if (!cls) return false
    const tokens = cls.trim().split(/\s+/)
    if (compound.classes.some((wanted) => !tokens.includes(wanted))) {
      return false
    }
  }
  for (const attr of compound.attrs) {
    if (!matchesAttr(node, attr)) return false
  }
  for (const pseudo of compound.pseudos) {
    switch (pseudo.kind) {
      case 'root':
        if (node.parentNode?.nodeType !== 9) return false
        break
      case 'empty':
        if (
          node.childNodes.some(
            (child) =>
              child.nodeType === 1 ||
              (child.nodeType === 3 && child.rawText.length > 0)
          )
        ) {
          return false
        }
        break
      case 'first-child': {
        const siblings = elementSiblings(node)
        if (siblings[0] !== node) return false
        break
      }
      case 'last-child': {
        const siblings = elementSiblings(node)
        if (siblings[siblings.length - 1] !== node) return false
        break
      }
      case 'only-child': {
        const siblings = elementSiblings(node)
        if (siblings.length !== 1 || siblings[0] !== node) return false
        break
      }
      case 'first-of-type': {
        const same = elementSiblings(node).filter(
          (child) => child.tagName === node.tagName
        )
        if (same[0] !== node) return false
        break
      }
      case 'last-of-type': {
        const same = elementSiblings(node).filter(
          (child) => child.tagName === node.tagName
        )
        if (same[same.length - 1] !== node) return false
        break
      }
      case 'nth-child': {
        const idx = elementSiblings(node).indexOf(node)
        if (idx === -1 || !matchesAnPlusB(idx + 1, pseudo.a, pseudo.b)) {
          return false
        }
        break
      }
      case 'nth-of-type': {
        const idx = elementSiblings(node)
          .filter((child) => child.tagName === node.tagName)
          .indexOf(node)
        if (idx === -1 || !matchesAnPlusB(idx + 1, pseudo.a, pseudo.b)) {
          return false
        }
        break
      }
      case 'not':
        if (
          pseudo.list.some((parts) =>
            matchesComplex(node, parts, parts.length - 1)
          )
        ) {
          return false
        }
        break
      case 'is':
      case 'where':
        if (
          !pseudo.list.some((parts) =>
            matchesComplex(node, parts, parts.length - 1)
          )
        ) {
          return false
        }
        break
      case 'has':
        if (!pseudo.list.some((rel) => matchesRelative(node, rel))) return false
        break
    }
  }
  return true
}

function matchesComplex(
  node: HtmlNode,
  parts: ComplexSelector,
  index: number,
  scopeRoot?: HtmlNode
): boolean {
  if (!matchesCompound(node, parts[index].compound)) return false
  if (index === 0) return true
  const combinator = parts[index].combinator
  if (combinator === '>') {
    const parent = node.parentNode
    if (!parent || parent.nodeType !== 1 || parent === scopeRoot) return false
    return matchesComplex(parent, parts, index - 1, scopeRoot)
  }
  if (combinator === ' ') {
    let cur = node.parentNode
    while (cur && cur.nodeType === 1 && cur !== scopeRoot) {
      if (matchesComplex(cur, parts, index - 1, scopeRoot)) return true
      cur = cur.parentNode
    }
    return false
  }
  if (combinator === '+') {
    const prev = previousElementSibling(node)
    return prev !== null && matchesComplex(prev, parts, index - 1, scopeRoot)
  }
  if (combinator === '~') {
    let prev = previousElementSibling(node)
    while (prev) {
      if (matchesComplex(prev, parts, index - 1, scopeRoot)) return true
      prev = previousElementSibling(prev)
    }
    return false
  }
  return false
}

class HtmlNode {
  nodeType: number
  tagName: string
  rawText: string
  attrs: Map<string, string>
  parentNode: HtmlNode | null = null
  childNodes: HtmlNode[] = []

  constructor(
    nodeType: number,
    tagName = '',
    rawText = '',
    attrs?: Map<string, string>
  ) {
    this.nodeType = nodeType
    this.tagName = tagName
    this.rawText = rawText
    this.attrs = attrs ?? new Map()
  }

  appendChild(child: HtmlNode) {
    child.parentNode = this
    this.childNodes.push(child)
  }

  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx !== -1) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }

  getAttribute(name: string): string | undefined {
    return this.attrs.get(name.toLowerCase())
  }

  removeAttribute(name: string) {
    this.attrs.delete(name.toLowerCase())
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.rawText
    if (this.nodeType === 8) return ''
    let out = ''
    for (const child of this.childNodes) out += child.textContent
    return out
  }

  querySelectorAll(selector: string): HtmlNode[] {
    const list = parseSelectorList(selector)
    const results: HtmlNode[] = []
    const walk = (parent: HtmlNode) => {
      for (const child of parent.childNodes) {
        if (child.nodeType !== 1) continue
        if (
          list.some((parts) => matchesComplex(child, parts, parts.length - 1))
        ) {
          results.push(child)
        }
        walk(child)
      }
    }
    walk(this)
    return results
  }

  querySelector(selector: string): HtmlNode | null {
    const list = parseSelectorList(selector)
    const walk = (parent: HtmlNode): HtmlNode | null => {
      for (const child of parent.childNodes) {
        if (child.nodeType !== 1) continue
        if (
          list.some((parts) => matchesComplex(child, parts, parts.length - 1))
        ) {
          return child
        }
        const nested = walk(child)
        if (nested) return nested
      }
      return null
    }
    return walk(this)
  }
}

function findRawCloseTag(raw: string, from: number, tagName: string): number {
  const tagLen = tagName.length
  let idx = raw.indexOf('<', from)
  while (idx !== -1) {
    if (raw.charCodeAt(idx + 1) === 47) {
      const end = idx + 2 + tagLen
      if (
        end <= raw.length &&
        raw.slice(idx + 2, end).toLowerCase() === tagName
      ) {
        const nextCode = end < raw.length ? raw.charCodeAt(end) : 62
        if (nextCode === 62 || nextCode === 47 || isAsciiSpace(nextCode)) {
          return idx
        }
      }
    }
    idx = raw.indexOf('<', idx + 1)
  }
  return -1
}

function parseHtml(raw: string, options: { comment?: boolean } = {}): HtmlNode {
  const root = new HtmlNode(9)
  const stack: HtmlNode[] = [root]
  const len = raw.length
  let pos = 0

  function appendText(text: string, decode: boolean) {
    if (!text) return
    stack[stack.length - 1].appendChild(
      new HtmlNode(3, '', decode ? decodeHtmlEntities(text) : text)
    )
  }

  function autoCloseFor(tagName: string) {
    const top = stack[stack.length - 1]
    if (top.nodeType !== 1) return
    if (top.tagName === 'p' && P_CLOSING_TAGS.has(tagName)) {
      stack.pop()
    } else if (tagName === 'li' && top.tagName === 'li') {
      stack.pop()
    } else if (
      (tagName === 'dt' || tagName === 'dd') &&
      (top.tagName === 'dt' || top.tagName === 'dd')
    ) {
      stack.pop()
    } else if (tagName === 'option' && top.tagName === 'option') {
      stack.pop()
    } else if (
      (tagName === 'td' || tagName === 'th') &&
      (top.tagName === 'td' || top.tagName === 'th')
    ) {
      stack.pop()
    } else if (tagName === 'tr') {
      while (
        stack.length > 1 &&
        (stack[stack.length - 1].tagName === 'td' ||
          stack[stack.length - 1].tagName === 'th' ||
          stack[stack.length - 1].tagName === 'tr')
      ) {
        stack.pop()
      }
    } else if (tagName === 'body' && top.tagName === 'head') {
      stack.pop()
    }
  }

  while (pos < len) {
    const lt = raw.indexOf('<', pos)
    if (lt === -1) {
      appendText(raw.slice(pos), true)
      break
    }
    if (lt > pos) {
      appendText(raw.slice(pos, lt), true)
      pos = lt
    }
    if (pos + 1 >= len) {
      appendText('<', false)
      break
    }
    const nextCode = raw.charCodeAt(pos + 1)

    // Comment or declaration (<!...)
    if (nextCode === 33) {
      if (raw.startsWith('<!--', pos)) {
        pos += 4
        let commentText = ''
        if (raw[pos] === '>') {
          pos++
        } else if (raw.startsWith('->', pos)) {
          pos += 2
        } else {
          const end = raw.indexOf('-->', pos)
          if (end === -1) {
            commentText = raw.slice(pos)
            pos = len
          } else {
            commentText = raw.slice(pos, end)
            pos = end + 3
          }
        }
        if (options.comment) {
          stack[stack.length - 1].appendChild(new HtmlNode(8, '', commentText))
        }
        continue
      }
      if (raw.startsWith('<![CDATA[', pos)) {
        pos += 9
        const end = raw.indexOf(']]>', pos)
        if (end === -1) {
          appendText(raw.slice(pos), false)
          pos = len
        } else {
          appendText(raw.slice(pos, end), false)
          pos = end + 3
        }
        continue
      }
      const end = raw.indexOf('>', pos + 2)
      pos = end === -1 ? len : end + 1
      continue
    }

    // Processing instruction (<?...)
    if (nextCode === 63) {
      const end = raw.indexOf('>', pos + 2)
      pos = end === -1 ? len : end + 1
      continue
    }

    // Closing tag (</...)
    if (nextCode === 47) {
      const nameStart = pos + 2
      let cursor = nameStart
      while (
        cursor < len &&
        !isAsciiSpace(raw.charCodeAt(cursor)) &&
        raw.charCodeAt(cursor) !== 62
      ) {
        cursor++
      }
      const tagName = raw.slice(nameStart, cursor).toLowerCase()
      const end = raw.indexOf('>', cursor)
      pos = end === -1 ? len : end + 1
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === tagName) {
          stack.length = i
          break
        }
      }
      continue
    }

    // Literal '<' not followed by an ASCII letter
    if (!isAsciiAlpha(nextCode)) {
      appendText('<', false)
      pos++
      continue
    }

    // Opening tag
    let cursor = pos + 1
    while (
      cursor < len &&
      !isAsciiSpace(raw.charCodeAt(cursor)) &&
      raw.charCodeAt(cursor) !== 47 &&
      raw.charCodeAt(cursor) !== 62
    ) {
      cursor++
    }
    const tagName = raw.slice(pos + 1, cursor).toLowerCase()
    const attrs = new Map<string, string>()
    let selfClosing = false

    while (cursor < len) {
      while (cursor < len && isAsciiSpace(raw.charCodeAt(cursor))) cursor++
      if (cursor >= len) break
      const ch = raw.charCodeAt(cursor)
      if (ch === 62) {
        cursor++
        break
      }
      if (ch === 47) {
        if (raw.charCodeAt(cursor + 1) === 62) {
          selfClosing = true
          cursor += 2
          break
        }
        cursor++
        continue
      }
      const attrStart = cursor
      while (
        cursor < len &&
        !isAsciiSpace(raw.charCodeAt(cursor)) &&
        raw.charCodeAt(cursor) !== 61 &&
        raw.charCodeAt(cursor) !== 47 &&
        raw.charCodeAt(cursor) !== 62
      ) {
        cursor++
      }
      const attrName = raw.slice(attrStart, cursor).toLowerCase()
      while (cursor < len && isAsciiSpace(raw.charCodeAt(cursor))) cursor++
      let attrValue = ''
      if (cursor < len && raw.charCodeAt(cursor) === 61) {
        cursor++
        while (cursor < len && isAsciiSpace(raw.charCodeAt(cursor))) cursor++
        if (cursor < len) {
          const q = raw.charCodeAt(cursor)
          if (q === 34 || q === 39) {
            cursor++
            const endQuote = raw.indexOf(q === 34 ? '"' : "'", cursor)
            if (endQuote === -1) {
              attrValue = decodeHtmlEntities(raw.slice(cursor))
              cursor = len
            } else {
              attrValue = decodeHtmlEntities(raw.slice(cursor, endQuote))
              cursor = endQuote + 1
            }
          } else {
            const valStart = cursor
            while (
              cursor < len &&
              !isAsciiSpace(raw.charCodeAt(cursor)) &&
              raw.charCodeAt(cursor) !== 62
            ) {
              cursor++
            }
            attrValue = decodeHtmlEntities(raw.slice(valStart, cursor))
          }
        }
      }
      if (attrName && !attrs.has(attrName)) {
        attrs.set(attrName, attrValue)
      }
    }
    pos = cursor

    autoCloseFor(tagName)
    const element = new HtmlNode(1, tagName, '', attrs)
    stack[stack.length - 1].appendChild(element)

    if (VOID_TAGS.has(tagName) || selfClosing) {
      continue
    }

    if (RAW_TEXT_TAGS.has(tagName) || RCDATA_TAGS.has(tagName)) {
      const closeIdx = findRawCloseTag(raw, pos, tagName)
      const content =
        closeIdx === -1 ? raw.slice(pos) : raw.slice(pos, closeIdx)
      if (content) {
        element.appendChild(
          new HtmlNode(
            3,
            '',
            RCDATA_TAGS.has(tagName) ? decodeHtmlEntities(content) : content
          )
        )
      }
      if (closeIdx === -1) {
        pos = len
      } else {
        const gt = raw.indexOf('>', closeIdx + 2 + tagName.length)
        pos = gt === -1 ? len : gt + 1
      }
      continue
    }

    stack.push(element)
  }

  return root
}

function stripComments(node: HtmlNode) {
  if (!node.childNodes?.length) return
  node.childNodes = node.childNodes.filter((child) => child.nodeType !== 8)
  for (const child of node.childNodes) stripComments(child)
}

// Inspect the server response, not the Flight payload. For Cache Components
// PPR streams, apply only exact React $RC/$RR/$RS swaps present in the same
// HTTP response so server-streamed SSR content (including stylesheet-gated
// boundaries and nested segments) is verified directly without executing
// scripts or hiding client-only fetch regressions.
function serverDocument(body: Buffer, resolveStreaming = false) {
  const raw = body.toString('utf8')
  const doc = parseHtml(raw, {
    comment: resolveStreaming,
  })
  let streamed = false
  if (resolveStreaming) {
    type StreamSwap =
      | { kind: 'boundary'; boundaryId: string; sourceId: string }
      | { kind: 'segment'; sourceId: string; placeholderId: string }
    const swaps: StreamSwap[] = []
    for (const script of doc.querySelectorAll('script')) {
      for (const match of script.textContent.matchAll(
        /\$(R[CRS])\("([BPS]:[A-Za-z0-9:_-]+)","([BPS]:[A-Za-z0-9:_-]+)"(?:\)|,)/g
      )) {
        const [, fn, firstId, secondId] = match
        if (fn === 'RS') {
          if (firstId.startsWith('S:') && secondId.startsWith('P:')) {
            swaps.push({
              kind: 'segment',
              sourceId: firstId,
              placeholderId: secondId,
            })
          }
        } else if (firstId.startsWith('B:') && secondId.startsWith('S:')) {
          swaps.push({
            kind: 'boundary',
            boundaryId: firstId,
            sourceId: secondId,
          })
        }
      }
    }
    for (const swap of swaps) {
      if (swap.kind === 'segment') {
        const source = doc.querySelector(`[id="${swap.sourceId}"]`)
        const placeholder = doc.querySelector(`[id="${swap.placeholderId}"]`)
        if (!source || !placeholder || !placeholder.parentNode) continue
        const parent = placeholder.parentNode
        const start = parent.childNodes.indexOf(placeholder)
        if (start < 0) continue
        source.remove()
        source.removeAttribute('hidden')
        const replacement = source.childNodes
        for (const child of replacement) child.parentNode = parent
        parent.childNodes.splice(start, 1, ...replacement)
        streamed = true
        continue
      }
      const template = doc.querySelector(`template[id="${swap.boundaryId}"]`)
      const source = doc.querySelector(`[id="${swap.sourceId}"]`)
      if (!template || !source || !template.parentNode) continue
      const parent = template.parentNode
      const start = parent.childNodes.indexOf(template)
      if (start < 0) continue
      let end = start + 1
      let depth = 0
      while (end < parent.childNodes.length) {
        const node = parent.childNodes[end]
        if (node.nodeType === 8) {
          const marker = node.rawText.trim()
          if (marker === '/$' || marker === '/&') {
            if (depth === 0) break
            depth--
          } else if (
            marker === '$' ||
            marker === '$?' ||
            marker === '$~' ||
            marker === '$!' ||
            marker === '&'
          ) {
            depth++
          }
        }
        end++
      }
      source.remove()
      source.removeAttribute('hidden')
      const replacement = source.childNodes
      for (const child of replacement) child.parentNode = parent
      parent.childNodes.splice(start, end - start, ...replacement)
      streamed = true
    }
    stripComments(doc)
  }
  for (const node of doc.querySelectorAll('script, style, template, [hidden]'))
    node.remove()
  return { doc, streamed }
}

function comparePreviewMetadata(
  before: Observation,
  row: Observation
): 'match' | 'additive' | 'mismatch' {
  if (
    row.previewTitle !== before.previewTitle ||
    row.previewCanonical !== before.previewCanonical
  ) {
    return 'mismatch'
  }
  if (row.previewTags === before.previewTags) return 'match'
  if (
    typeof before.previewTags !== 'string' ||
    typeof row.previewTags !== 'string'
  ) {
    return 'mismatch'
  }
  const beforeEntries = JSON.parse(before.previewTags) as [string, string[]][]
  const afterEntries = JSON.parse(row.previewTags) as [string, string[]][]
  const beforeMap = new Map(beforeEntries)
  const afterMap = new Map(afterEntries)
  for (const [key, hashes] of beforeMap) {
    const next = afterMap.get(key)
    if (
      !next ||
      next.length !== hashes.length ||
      next.some((hash, i) => hash !== hashes[i])
    ) {
      return 'mismatch'
    }
  }
  const sameHashes = (a: string[] | undefined, b: string[] | undefined) =>
    !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i])
  const hasOg = [...afterMap.keys()].some((k) => k.startsWith('og:'))
  for (const [key, hashes] of afterMap) {
    if (beforeMap.has(key)) continue
    if (
      row.status === 404 &&
      key === 'robots' &&
      sameHashes(hashes, [NOINDEX_HASH])
    ) {
      continue
    }
    if (key === 'twitter:card' && hasOg && hashes.length === 1) continue
    if (
      key === 'twitter:title' &&
      ((typeof row.previewTitle === 'string' &&
        sameHashes(hashes, [row.previewTitle])) ||
        sameHashes(hashes, afterMap.get('og:title')))
    ) {
      continue
    }
    if (
      key === 'twitter:description' &&
      (sameHashes(hashes, afterMap.get('description')) ||
        sameHashes(hashes, afterMap.get('og:description')))
    ) {
      continue
    }
    if (
      (key === 'twitter:image' ||
        key === 'twitter:image:width' ||
        key === 'twitter:image:height') &&
      sameHashes(hashes, afterMap.get(key.replace('twitter:', 'og:')))
    ) {
      continue
    }
    if (
      key === 'og:title' &&
      typeof row.previewTitle === 'string' &&
      sameHashes(hashes, [row.previewTitle])
    ) {
      continue
    }
    if (
      key === 'og:description' &&
      sameHashes(hashes, afterMap.get('description'))
    ) {
      continue
    }
    return 'mismatch'
  }
  return 'additive'
}

async function observe(
  origin: string,
  basePath: string,
  probe: Probe
): Promise<{ row: Observation; deployment: string | null; streamed: boolean }> {
  const headers: Record<string, string> = {}
  if (probe.preview) headers['User-Agent'] = 'facebookexternalhit/1.1'
  if (probe.language) headers['Accept-Language'] = probe.language
  if (probe.cookie) headers.Cookie = `NEXT_LOCALE=${probe.cookie}`
  const { response, body } = await get(origin, basePath + probe.path, headers)
  const type = response.headers.get('content-type')?.split(';')[0] ?? null
  const html =
    type === 'text/html'
      ? body.toString('utf8').match(/<html\b[^>]*>/i)?.[0]
      : null
  const location = response.headers.get('location')
  const target = location?.startsWith(origin + '/')
    ? location.slice(origin.length)
    : location
  const sourcePath = (basePath + probe.path).split('?')[0]
  const slashRedirect =
    target?.split('?')[0] ===
    (sourcePath.endsWith('/') ? sourcePath.slice(0, -1) : sourcePath + '/')
  const parsed =
    type === 'text/html' && (response.status === 200 || response.status === 404)
      ? serverDocument(body, response.status === 200)
      : null
  const doc = parsed?.doc ?? null
  const errorPage = response.status === 404 ? doc?.querySelector('body') : null
  // Browser replay comes after these GETs. An incorrect first response can
  // otherwise warm the cache and leave every subsequent check green.
  const main = doc?.querySelector('main')
  const text = main?.textContent.trim().replace(/\s+/g, ' ')
  const initialText = response.status === 200 && text ? fingerprint(text) : null
  const head = probe.preview ? doc?.querySelector('head') : null
  const rawTitle = head?.querySelector('title')?.textContent
  const rawCanonical = head
    ?.querySelector('link[rel="canonical"]')
    ?.getAttribute('href')
  const previewTitle =
    head && typeof rawTitle === 'string' ? fingerprint(rawTitle) : null
  const previewCanonical =
    head && typeof rawCanonical === 'string' ? fingerprint(rawCanonical) : null
  let previewTags: string | null = null
  if (head) {
    const grouped = new Map<string, string[]>()
    for (const tag of head.querySelectorAll('meta')) {
      const rawKey = tag.getAttribute('property') ?? tag.getAttribute('name')
      if (!rawKey || !/^(description$|robots$|og:|twitter:)/i.test(rawKey))
        continue
      const key = rawKey.toLowerCase()
      const rawContent = tag.getAttribute('content') ?? ''
      const content =
        key === 'robots'
          ? rawContent
              .split(',')
              .map((part) => part.trim().toLowerCase())
              .join(', ')
          : rawContent
      const list = grouped.get(key) ?? []
      list.push(fingerprint(content))
      grouped.set(key, list)
    }
    const entries = [...grouped.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, hashes]) => [key, hashes.sort()])
    previewTags = JSON.stringify(entries)
  }
  // Both a branded 404 and its generic replacement have text. Compare the
  // original recovery UI without storing its content or link destinations.
  const notFoundUI =
    probe.route === '/404' && errorPage
      ? fingerprint(
          JSON.stringify([
            errorPage.textContent.trim().replace(/\s+/g, ' '),
            errorPage
              .querySelectorAll('a[href]')
              .map((link) => link.getAttribute('href')),
          ])
        )
      : null
  // Login redirects can contain private query parameters. Compare their
  // destinations without recording them or the generated locale cookie.
  return {
    deployment: html?.match(/\sdata-dpl-id=["']([^"']+)["']/i)?.[1] ?? null,
    streamed: parsed?.streamed ?? false,
    row: {
      status: response.status,
      initialText,
      previewTitle,
      previewCanonical,
      previewTags,
      has404Text:
        response.status === 404 && type === 'text/html'
          ? Number(!!errorPage?.textContent.trim())
          : null,
      notFoundUI,
      slashRedirect: Number(slashRedirect),
      poweredBy: Number(response.headers.has('x-powered-by')),
      location: target ? fingerprint(target) : null,
      cacheControl: cachePolicy(response),
      csp: normalizeCsp(response.headers.get('content-security-policy')),
      corp:
        response.headers
          .get('cross-origin-resource-policy')
          ?.trim()
          .toLowerCase() ?? null,
      xFrameOptions:
        response.headers.get('x-frame-options')?.trim().toUpperCase() ?? null,
      type,
      language: response.headers.get('content-language'),
      lang: html?.match(/\slang=["']([^"']*)["']/i)?.[1] ?? null,
      dir: html?.match(/\sdir=["']([^"']*)["']/i)?.[1] ?? null,
    },
  }
}

function localAssetUrl(
  requestUrl: URL,
  origin: string,
  basePath: string,
  assetPrefix: string
): string | null {
  if (!assetPrefix) return null
  const protocolRelative = assetPrefix.startsWith('//')
  let prefixUrl: URL
  try {
    prefixUrl = new URL(protocolRelative ? `http:${assetPrefix}` : assetPrefix)
  } catch {
    return null
  }
  if (
    protocolRelative
      ? requestUrl.host !== prefixUrl.host
      : requestUrl.origin !== prefixUrl.origin
  ) {
    return null
  }
  if (prefixUrl.origin === origin) return null
  const prefixPath = prefixUrl.pathname.replace(/\/$/, '')
  let localPathname: string | null = null
  if (requestUrl.pathname.startsWith(`${prefixPath}/_next/`)) {
    localPathname = `${basePath}${requestUrl.pathname.slice(prefixPath.length)}`
  } else if (
    basePath &&
    requestUrl.pathname.startsWith(`${prefixPath}${basePath}/_next/`)
  ) {
    localPathname = requestUrl.pathname.slice(prefixPath.length)
  }
  if (!localPathname) return null
  const rewritten = new URL(localPathname + requestUrl.search, origin)
  return rewritten.origin === origin ? rewritten.href : null
}

// The browser can follow redirects without another route callback. Inspect
// each hop before handing the response back to Chromium. Never hit external
// origins: rewrite first-party CDN-prefixed /_next/ assets to the local server,
// and fulfill blocked third-party static subresources with empty stubs so CDN
// script/style loaders don't throw spurious baseline pageerrors.
async function localRead(
  route: Route,
  origin: string,
  basePath: string,
  assetPrefix: string
): Promise<'ok' | 'blocked-write'> {
  const request = route.request()
  let requestUrl: URL
  try {
    requestUrl = new URL(request.url())
  } catch {
    await route.abort()
    return 'ok'
  }
  let fetchUrl: string | undefined
  if (requestUrl.origin !== origin) {
    const rewritten =
      request.method() === 'GET' || request.method() === 'HEAD'
        ? localAssetUrl(requestUrl, origin, basePath, assetPrefix)
        : null
    if (rewritten) {
      fetchUrl = rewritten
    } else {
      const resourceType = request.resourceType()
      if (resourceType === 'script') {
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: '',
        })
        return 'ok'
      }
      if (resourceType === 'stylesheet') {
        await route.fulfill({
          status: 200,
          contentType: 'text/css',
          body: '',
        })
        return 'ok'
      }
      if (
        resourceType === 'image' ||
        resourceType === 'font' ||
        resourceType === 'media'
      ) {
        await route.fulfill({ status: 204, body: '' })
        return 'ok'
      }
      await route.abort()
      return 'ok'
    }
  }
  const response = await route.fetch({
    ...(fetchUrl ? { url: fetchUrl } : {}),
    maxRedirects: 0,
    timeout: 15000,
  })
  const location = response.headers().location
  if (location) {
    let redirectUrl: URL
    try {
      redirectUrl = new URL(location, fetchUrl ?? requestUrl)
    } catch {
      await route.abort()
      return 'ok'
    }
    if (redirectUrl.origin !== origin) {
      await route.abort()
      return 'ok'
    }
    // Chromium follows 307/308 redirects without re-invoking context.route
    // while preserving the POST method, which could hit an unreviewed
    // same-origin write endpoint.
    if (
      request.method() === 'POST' &&
      (response.status() === 307 || response.status() === 308)
    ) {
      await route.abort()
      return 'blocked-write'
    }
  }
  if (fetchUrl && !response.headers()['access-control-allow-origin']) {
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        'access-control-allow-origin': origin,
      },
    })
    return 'ok'
  }
  await route.fulfill({ response })
  return 'ok'
}

function visible(page: Page, selector: string) {
  // Cache Components may preserve a hidden copy of the previous screen.
  return page.locator(`css=${selector}`).filter({ visible: true })
}

async function browserSnapshot(
  page: Page,
  selector: string | null,
  origin: string
) {
  const element = selector ? visible(page, selector) : null
  const shown = element
    ? await element.waitFor({ state: 'visible', timeout: 5000 }).then(
        () => true,
        () => false
      )
    : false
  const state =
    element && shown
      ? await element.evaluate((node) => {
          // Text content alone misses changed control state. Don't read input values.
          const controlSelector =
            'input:not([type=hidden]),select,button,textarea,[aria-pressed],[aria-expanded],[aria-checked]'
          const anchors = Array.from(node.querySelectorAll('a[href]'))
          if (node.matches('a[href]')) anchors.unshift(node)
          const controls = Array.from(node.querySelectorAll(controlSelector))
          if (node.matches(controlSelector)) controls.unshift(node)
          return {
            text:
              node instanceof HTMLElement ? node.innerText : node.textContent,
            links: anchors
              .filter((a) => a.checkVisibility({ visibilityProperty: true }))
              .map((a) => a.getAttribute('href')),
            // A visible wrapper can also contain a previous route hidden by Activity.
            controls: controls
              .filter((control) =>
                control.checkVisibility({ visibilityProperty: true })
              )
              .map((control) => [
                control.tagName,
                control.matches(':checked'),
                control.matches(':disabled'),
                control instanceof HTMLSelectElement
                  ? control.selectedIndex
                  : null,
                control.getAttribute('aria-pressed'),
                control.getAttribute('aria-expanded'),
                control.getAttribute('aria-checked'),
              ]),
          }
        })
      : null
  const { title, description, canonical, ...metadata } = await page.evaluate(
    () => ({
      title: document.title,
      description:
        document
          .querySelector('meta[name="description"]')
          ?.getAttribute('content') ?? null,
      canonical:
        document.querySelector<HTMLLinkElement>('link[rel="canonical"]')
          ?.href ?? null,
      colorScheme:
        document
          .querySelector('meta[name="color-scheme"]')
          ?.getAttribute('content') ?? null,
      lang: document.documentElement.lang,
      dir: document.documentElement.dir,
    })
  )
  return {
    ...metadata,
    // Metadata can contain user content. Ignore only the ephemeral test origin.
    title: fingerprint(title),
    description: description === null ? null : fingerprint(description),
    canonical:
      canonical === null
        ? null
        : fingerprint(
            canonical.startsWith(origin + '/')
              ? canonical.slice(origin.length)
              : canonical
          ),
    text: state ? fingerprint(state.text ?? '') : null,
    links: state?.links.length
      ? fingerprint(JSON.stringify(state.links))
      : null,
    controls: state?.controls.length
      ? fingerprint(JSON.stringify(state.controls))
      : null,
    path: fingerprint(page.url().slice(origin.length)),
  }
}

type BrowserContextMeta = {
  caseIndex: number
  path: string
  javaScriptEnabled: boolean
  selector: string | null
  step?: boolean
}

async function waitForStreamReveal(page: Page, javaScriptEnabled: boolean) {
  if (!javaScriptEnabled) return
  // React 19 throttles streaming Suspense reveals ($RV) up to 300ms after load.
  await page
    .waitForFunction(() => !document.querySelector('template[id^="B:"]'), {
      timeout: 5000,
    })
    .catch(() => {})
}

async function observePage(
  context: BrowserContext,
  origin: string,
  basePath: string,
  assetPrefix: string,
  test: Plan['browser'][number],
  label: string,
  meta: BrowserContextMeta,
  allowedReadOnlyPosts: Set<string>,
  record: (sample: string, row: Observation, meta?: BrowserContextMeta) => void
) {
  const page = await context.newPage()
  let closing = false
  let errors = 0
  let documents = 0
  let documentStatus: number | null = null
  let blockedWrites = 0
  try {
    page.setDefaultTimeout(5000)
    page.setDefaultNavigationTimeout(15000)
    await context.route('**/*', async (route) => {
      try {
        const request = route.request()
        const url = new URL(request.url())
        // Pages uses HEAD to revalidate data after a client navigation.
        // Only explicitly reviewed same-origin read-only POST paths may pass.
        if (!['GET', 'HEAD'].includes(request.method())) {
          if (
            request.method() === 'POST' &&
            url.origin === origin &&
            allowedReadOnlyPosts.has(url.pathname)
          ) {
            if (
              (await localRead(route, origin, basePath, assetPrefix)) ===
              'blocked-write'
            ) {
              blockedWrites++
            }
            return
          }
          if (url.origin === origin) blockedWrites++
          return await route.abort()
        }
        await localRead(route, origin, basePath, assetPrefix)
      } catch {
        // Prefetches can be cancelled by a transition or by teardown.
        // Never let a late fulfill turn into an unhandled rejection.
        if (!closing && !route.request().failure()) errors++
        await route.abort().catch(() => {})
      }
    })
    await context.routeWebSocket('**/*', (socket) => socket.close())
    page.on('pageerror', () => errors++)
    page.on('console', (message) => {
      if (
        message.type() === 'error' &&
        /hydration|hydrating|Minified React error #418/i.test(message.text())
      )
        errors++
    })
    page.on('response', (response) => {
      if (
        response.request().isNavigationRequest() &&
        response.frame() === page.mainFrame()
      ) {
        documents++
        documentStatus = response.status()
      }
    })
    await page.goto(origin + test.path)
    await waitForStreamReveal(page, meta.javaScriptEnabled)
    record(
      label,
      {
        ...(await browserSnapshot(page, test.selector, origin)),
        status: documentStatus,
        errors,
        blockedWrites,
      },
      meta
    )
    // The initial view is compared in both modes. A script-driven
    // transition only makes sense in the hydrated context.
    if (!test.steps?.length) return
    for (const [i, step] of test.steps.entries()) {
      const action = 'click' in step ? 'click' : step.action
      const sample = `${label} step ${i + 1} (${action})`
      const before = documents
      const beforeUrl = page.url()
      let expectsUrlChange = action === 'back' || action === 'forward'
      try {
        if ('click' in step) {
          const target = visible(page, step.click)
          const href = await target
            .evaluate((node) => {
              const link = node.closest('a[href]')
              return link ? (link as HTMLAnchorElement).href : null
            })
            .catch(() => null)
          if (href) {
            const current = new URL(beforeUrl)
            const next = new URL(href, beforeUrl)
            expectsUrlChange =
              next.origin === origin &&
              (next.pathname !== current.pathname ||
                next.search !== current.search)
          }
          await target.click()
        } else if (step.action === 'reload') {
          await page.reload()
          await waitForStreamReveal(page, meta.javaScriptEnabled)
        } else if (step.action === 'back') await page.goBack()
        else await page.goForward()
      } catch {
        throw new Error(
          `${sample} could not complete. Check the action and its visible result.`
        )
      }
      if (expectsUrlChange) {
        await page
          .waitForFunction(
            (previous) => window.location.href !== previous,
            beforeUrl,
            {
              timeout: 5000,
            }
          )
          .catch(() => {})
        await page
          .waitForLoadState('networkidle', { timeout: 5000 })
          .catch(() => {})
        await page
          .evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve())
                )
              )
          )
          .catch(() => {})
        await waitForStreamReveal(page, meta.javaScriptEnabled)
      }
      const row = await browserSnapshot(page, step.selector, origin)
      record(
        sample,
        {
          ...row,
          errors,
          blockedWrites,
          documentNavigation: Number(documents > before),
          status: documents > before ? documentStatus : null,
        },
        { ...meta, step: true }
      )
    }
  } finally {
    closing = true
    await page.close()
    await context.unrouteAll({ behavior: 'wait' })
    await context.close()
  }
}

async function launchChromium() {
  const requireFromApp = createRequire(join(process.cwd(), 'package.json'))
  const loaders = [requireFromApp, require]
  const packages = ['@playwright/test', 'playwright', 'playwright-core']
  const seen = new Set<unknown>()
  let launchError: unknown
  let loadError: unknown
  for (const pkg of packages) {
    for (const load of loaders) {
      let chromium: typeof import('@playwright/test').chromium | undefined
      try {
        const mod = load(pkg) as {
          chromium?: typeof import('@playwright/test').chromium
        }
        chromium = mod?.chromium
      } catch (error) {
        loadError ??= error
        continue
      }
      if (!chromium || seen.has(chromium)) continue
      seen.add(chromium)
      try {
        return await chromium.launch()
      } catch (error) {
        launchError ??= error
      }
    }
  }
  const error = launchError ?? loadError
  throw error instanceof Error
    ? error
    : new Error(
        'Install @playwright/test, playwright or playwright-core with Chromium to run browser replay.'
      )
}

async function observeBrowser(
  origin: string,
  basePath: string,
  assetPrefix: string,
  cases: Plan['browser'],
  allowedReadOnlyPosts: Set<string>,
  record: (sample: string, row: Observation, meta?: BrowserContextMeta) => void
) {
  const posixLocale = /(?:^C(?:\.|$)|^POSIX$|@posix)/i.test(
    process.env.LC_ALL ?? process.env.LANG ?? ''
  )
  const browser = await launchChromium()
  try {
    for (const [index, test] of cases.entries()) {
      for (const javaScriptEnabled of [false, true]) {
        const label = `browser #${index + 1} JS ${javaScriptEnabled ? 'on' : 'off'}`
        const context = await browser.newContext({
          javaScriptEnabled,
          locale: test.locale ?? (posixLocale ? 'en-US' : undefined),
          serviceWorkers: 'block',
        })
        const selector =
          javaScriptEnabled && test.hydratedSelector
            ? test.hydratedSelector
            : test.selector
        await observePage(
          context,
          origin,
          basePath,
          assetPrefix,
          {
            ...test,
            path: basePath + test.path,
            selector,
            steps: javaScriptEnabled ? test.steps : undefined,
          },
          label,
          {
            caseIndex: index,
            path: test.path,
            javaScriptEnabled,
            selector,
          },
          allowedReadOnlyPosts,
          record
        )
      }
    }
  } finally {
    await browser.close()
  }
}

// The app's own fixture performs the update. Never execute a command or
// submit a mutation from the request plan. EOF, cancellation and timeout
// must not silently turn a freshness test into two identical warm reads.
async function waitForUpdate() {
  const input = createInterface({
    input: process.stdin,
    terminal: false,
    signal: AbortSignal.timeout(120_000),
  })
  try {
    console.error(
      'Apply the reviewed update to your isolated local fixture, then type ready within 120 seconds.'
    )
    for await (const line of input) {
      if (line === 'ready') return
      break
    }
    throw new Error('The local fixture update was not confirmed.')
  } finally {
    input.close()
  }
}

async function observeFreshness(
  origin: string,
  basePath: string,
  plan: Freshness,
  original: Observation[] | undefined,
  record: (sample: string, row: Observation) => void
) {
  // Read the response directly: a hydration fetch or a browser retry can
  // hide an incorrect first response from a stale-while-revalidate cache.
  async function sample(phase: string) {
    const rows = await Promise.all(
      plan.targets.map(async ({ path, selector }, i) => {
        const { response, body } = await get(origin, basePath + path)
        const label = `freshness #${i + 1} ${phase}`
        const { status } = response
        const cacheControl = cachePolicy(response)
        if (status === 404)
          return { label, status, revision: null, cacheControl }
        if (
          status !== 200 ||
          response.headers.get('content-type')?.split(';')[0] !== 'text/html'
        )
          throw new Error(
            `${label} needs a direct HTML response (received ${response.status}).`
          )
        const matches = serverDocument(body, true).doc.querySelectorAll(
          selector
        )
        const text = matches[0]?.textContent.trim()
        if (matches.length !== 1 || !text)
          throw new Error(
            `${label} needs exactly one nonempty server-rendered revision.`
          )
        return {
          label,
          status,
          revision: fingerprint(text),
          cacheControl,
        }
      })
    )
    for (const { label, ...row } of rows) record(label, row)
    return rows
  }
  const before = await sample('before')
  const warm = await sample('warm')
  for (const [i, row] of before.entries()) {
    // Never prompt for an update on an incorrectly seeded app.
    if (original && row.revision !== original[i].revision) {
      throw new Error(
        `${row.label}: restore the same starting data as the original app.`
      )
    }
    if (row.revision !== warm[i].revision) {
      throw new Error(
        `Freshness #${i + 1} changed before the update. Use a stable fixture and selector.`
      )
    }
  }
  await waitForUpdate()
  const first = await sample('first')
  await delay(plan.settleMs)
  const settled = await sample('settled')
  if (!original) {
    for (const [i, { expect }] of plan.targets.entries()) {
      const initial = before[i].revision
      const final = settled[i].revision
      if (expect === 'unchanged') {
        if (first[i].revision !== initial || final !== initial)
          throw new Error(`Baseline freshness #${i + 1} unexpectedly changed.`)
        continue
      }
      if (initial === final)
        throw new Error(
          `Baseline freshness #${i + 1} did not change. Check the fixture and settling interval.`
        )
      const actual =
        initial === null ? 'published' : final === null ? 'deleted' : 'changed'
      if (actual !== expect)
        throw new Error(
          `Baseline freshness #${i + 1} expected ${expect}, observed ${actual}.`
        )
    }
  }
}

// Only the original build knows which dynamic routes had fallback: false.
// Never invent URLs: require a reviewed unlisted path, not another query
// or trailing slash on a known static page.
function closedPaths(
  inventory: PagesRouterInventory,
  plan: Plan,
  { dynamicRoutes, routes, notFoundRoutes }: PrerenderManifest
) {
  const untested = new Map<string, Set<string>>()
  const dynamic = inventory.pages.filter(({ route }) => route.includes('['))
  if (!dynamic.length) return untested
  const listed = new Set([...Object.keys(routes), ...(notFoundRoutes ?? [])])
  for (const { route } of dynamic) {
    if (dynamicRoutes[route]?.fallback !== false) continue
    const candidates = new Set<string>()
    for (const path of plan.paths[route]) {
      if (path.includes('?')) continue
      const sample = path.replace(/\/$/, '') || '/'
      const decoded = decodeURI(sample)
      if (
        listed.has(sample) ||
        listed.has(decoded) ||
        inventory.i18n?.locales.some((locale) =>
          listed.has(`/${locale}${decoded === '/' ? '' : decoded}`)
        )
      )
        continue
      candidates.add(sample)
    }
    if (!candidates.size)
      throw new Error(
        `Add an unlisted path for ${route} to requests.json to check fallback: false.`
      )
    untested.set(route, candidates)
  }
  return untested
}

// Final HTML can match after waiting for the entire document. Compare the
// initial HTML classification too. Blocking ISR misses aren't dynamic shells.
// Ignore root-param fallback entries (e.g. /[lang]/...) when concrete locales
// for the exact same route pattern already have non-empty prerendered shells.
function emptyDynamicShells(manifest: PrerenderManifest) {
  const shells = new Map<string, string>()
  const nonEmptyStaticSrcRoutes = new Set<string>()
  for (const entry of Object.values(manifest.routes)) {
    if (entry.response !== 'empty' && entry.srcRoute) {
      nonEmptyStaticSrcRoutes.add(entry.srcRoute)
    }
  }
  const nonEmptyDynamicKeys = Object.entries(manifest.dynamicRoutes)
    .filter(([, entry]) => entry.response !== 'empty')
    .map(([key]) => key)
  function hasConcreteNonEmptyShell(
    pattern: string,
    rootParams: readonly string[]
  ) {
    if (nonEmptyStaticSrcRoutes.has(pattern)) return true
    if (!nonEmptyDynamicKeys.length) return false
    const rootSet = new Set(rootParams)
    const patternSegments = pattern.split('/')
    return nonEmptyDynamicKeys.some((key) => {
      const keySegments = key.split('/')
      if (keySegments.length !== patternSegments.length) return false
      return patternSegments.every((segment, i) => {
        const match = segment.match(/^\[(?:\[\.\.\.)?(?:\.\.\.)?([^\]]+)\]\]?$/)
        if (match && rootSet.has(match[1])) {
          return keySegments[i].length > 0
        }
        return keySegments[i] === segment
      })
    })
  }
  for (const [isDynamic, group] of [
    [false, manifest.routes],
    [true, manifest.dynamicRoutes],
  ] as const) {
    for (const [path, entry] of Object.entries(group)) {
      if (
        entry.response === 'empty' &&
        entry.compute === 'dynamic' &&
        entry.routeType !== 'route'
      ) {
        const rootParams =
          isDynamic && 'fallbackRootParams' in entry
            ? entry.fallbackRootParams
            : undefined
        if (
          Array.isArray(rootParams) &&
          rootParams.length > 0 &&
          hasConcreteNonEmptyShell(path, rootParams)
        ) {
          continue
        }
        // Compare individual outputs, but report a dynamic route only once.
        shells.set(
          fingerprint(path),
          ('srcRoute' in entry && entry.srcRoute) || path
        )
      }
    }
  }
  return shells
}

// Read once: ownership checks and the baseline fingerprint must use the same plan.
export function readRequestPlan(inventory: PagesRouterInventory): Plan {
  const plan: Plan = JSON.parse(
    readFileSync(join(__dirname, 'requests.json'), 'utf8')
  )
  const options = [
    'paths',
    'previewPaths',
    'allowReadOnlyPosts',
    'browser',
    'freshness',
    'exceptions',
    'sameRouter',
    'notFoundPath',
  ]
  if (Object.keys(plan).some((key) => !options.includes(key))) {
    throw new Error(`Unknown request plan option. Use ${options.join(', ')}.`)
  }
  if (plan.allowReadOnlyPosts !== undefined) {
    if (
      !Array.isArray(plan.allowReadOnlyPosts) ||
      plan.allowReadOnlyPosts.some((path) => {
        if (typeof path !== 'string' || path.includes('?')) return true
        localPath(path)
        return false
      })
    ) {
      throw new Error(
        'allowReadOnlyPosts must list local pathnames starting with a single slash and no query string.'
      )
    }
  }
  const routes = new Set(inventory.pages.map(({ route }) => route))
  const { exceptions = {}, sameRouter = [] } = plan
  if (
    !exceptions ||
    typeof exceptions !== 'object' ||
    Array.isArray(exceptions) ||
    Object.entries(exceptions).some(
      ([route, outcome]) =>
        !routes.has(route) || (outcome !== 'retained' && outcome !== 'endpoint')
    )
  )
    throw new Error(
      'Plan exceptions must map original route patterns to retained or endpoint.'
    )
  if (
    !Array.isArray(sameRouter) ||
    sameRouter.some(
      (group) =>
        !Array.isArray(group) ||
        group.length < 2 ||
        new Set(group).size !== group.length ||
        group.some(
          (route) => !routes.has(route) || exceptions[route] === 'endpoint'
        )
    )
  ) {
    throw new Error(
      'Each sameRouter group needs at least two distinct original UI route patterns.'
    )
  }
  return plan
}

function detectAutoStaticRoutes(
  inventory: PagesRouterInventory,
  distDir: string
) {
  const pagesManifest: Record<string, string> = JSON.parse(
    readFileSync(join(distDir, 'server/pages-manifest.json'), 'utf8')
  )
  const locales = inventory.i18n?.locales ?? []
  const autoStatic: string[] = []
  for (const { route } of inventory.pages) {
    const direct = pagesManifest[route]
    if (typeof direct === 'string' && direct.endsWith('.html')) {
      autoStatic.push(route)
      continue
    }
    if (
      locales.length > 0 &&
      locales.every((locale) => {
        const entry = pagesManifest[`/${locale}${route === '/' ? '' : route}`]
        return typeof entry === 'string' && entry.endsWith('.html')
      })
    ) {
      autoStatic.push(route)
    }
  }
  return autoStatic
}

export async function replayPagesRouter(
  inventory: PagesRouterInventory,
  distDir: string,
  port: string,
  baseline: boolean,
  plan: Plan,
  retainedRoutes?: Set<string>
) {
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error('Provide a local server port.')
  const origin = `http://127.0.0.1:${Number(port)}`
  const probes = probesFor(inventory, plan, distDir, baseline)
  const file = join(__dirname, 'baseline.json')
  if (baseline && existsSync(file))
    throw new Error(
      'A baseline already exists. Keep it unchanged and use --verify.'
    )
  const planId = fingerprint(JSON.stringify({ inventory, plan, probes }))
  const original: Baseline | null = baseline
    ? null
    : JSON.parse(readFileSync(file, 'utf8'))
  const interactionChecks = plan.browser.reduce(
    (n, item) => n + (item.steps?.length ?? 0),
    0
  )
  const freshnessChecks = (plan.freshness?.targets.length ?? 0) * 4
  const expectedLength =
    2 * (probes.length + plan.browser.length) +
    interactionChecks +
    freshnessChecks
  if (
    !baseline &&
    (original?.plan !== planId ||
      !original.buildId ||
      !original.settings ||
      !Array.isArray(original.emptyShells) ||
      !Array.isArray(original.observations) ||
      original.observations.length !== expectedLength)
  )
    throw new Error(
      'The baseline does not match the original routes and request plan.'
    )
  const { config } = JSON.parse(
    readFileSync(join(distDir, 'required-server-files.json'), 'utf8')
  )
  // A working HTML sample says nothing about the deployment artifact or
  // prefetch policy. An unset prefetch option may be chosen during adoption.
  const settings: Baseline['settings'] = {
    output: config.output ?? 'default',
    assetPrefix: fingerprint(config.assetPrefix ?? ''),
    partialPrefetching: config.partialPrefetching,
  }
  const configChanges: string[] = []
  if (original) {
    for (const key of [
      'output',
      'assetPrefix',
      'partialPrefetching',
    ] as const) {
      if (
        original.settings[key] !== undefined &&
        original.settings[key] !== settings[key]
      )
        configChanges.push(key)
    }
  }
  const prerender: PrerenderManifest = JSON.parse(
    readFileSync(join(distDir, 'prerender-manifest.json'), 'utf8')
  )
  const emptyShells = emptyDynamicShells(prerender)
  const previous = new Set(original?.emptyShells)
  const newEmptyShells = new Set<string>()
  if (original) {
    for (const [path, route] of emptyShells) {
      if (!previous.has(path)) newEmptyShells.add(route)
    }
  }
  const untested = baseline
    ? closedPaths(inventory, plan, prerender)
    : new Map<string, Set<string>>()
  const { basePath } = inventory
  if (basePath) localPath(basePath)
  const buildId = readFileSync(join(distDir, 'BUILD_ID'), 'utf8').trim()
  if (!buildId || /[/\\]/.test(buildId) || buildId === '.' || buildId === '..')
    throw new Error('Invalid build ID.')
  const manifest = readFileSync(
    join(distDir, 'static', buildId, '_buildManifest.js')
  )
  async function checkBuild() {
    const { response, body } = await get(
      origin,
      `${basePath}/_next/static/${encodeURIComponent(buildId)}/_buildManifest.js`
    )
    if (
      !response.ok ||
      !body.equals(manifest) ||
      readFileSync(join(distDir, 'BUILD_ID'), 'utf8').trim() !== buildId
    )
      throw new Error(
        'Local server does not match the selected build manifest. Restart it after rebuilding.'
      )
  }
  await checkBuild()
  const autoStaticRoutes = baseline
    ? detectAutoStaticRoutes(inventory, distDir)
    : (original?.autoStaticRoutes ?? [])
  const autoStatic = new Set(autoStaticRoutes)
  const fallbackTrueRoutes = baseline
    ? Object.entries(prerender.dynamicRoutes)
        .filter(([, entry]) => typeof entry.fallback === 'string')
        .map(([route]) => route)
    : (original?.fallbackTrueRoutes ?? [])
  const fallbackTrue = new Set(fallbackTrueRoutes)
  const hasCustomPages404 = Boolean(
    inventory.special?.some(({ route }) => route === '/404')
  )
  const routeContentTypes = new Map<string, Set<string | null>>()
  const observations: Observation[] = []
  const changes: { sample: string; fields: string[]; status?: string }[] = []
  const frameworkChanges = {
    staticCacheHeaders: new Set<string>(),
    fallbackCacheHeaders: new Set<string>(),
    defaultLocaleSlashRedirects: new Set<string>(),
    redirectHeaders: new Set<string>(),
    previewCacheBypass: new Set<string>(),
    streamedRoutes: new Set<string>(),
    upgradedNavigations: new Set<string>(),
    additiveMetadata: new Set<string>(),
  }
  const ordinaryPolicyOk = new Map<string, boolean>()
  const ordinaryPathClean = new Map<string, boolean>()
  const pendingPreviewBypass: { path: string; sample: string }[] = []
  const pendingDefaultLocaleRootSlash: {
    path: string
    strippedPath: string
    sample: string
    fields: string[]
    statusDiff: string
  }[] = []
  const streamedVisits = new Map<string, number>()
  const streamedPaths = new Set<string>()
  const pendingStreamedBrowser = new Map<
    number,
    { path: string; sample: string; fields: string[] }
  >()
  const metaKeys = new Set(['previewTitle', 'previewCanonical', 'previewTags'])
  const bodyKeys = new Set(['text', 'links', 'controls'])
  const defaultLocaleLower = inventory.i18n?.defaultLocale.toLowerCase()
  function record(
    sample: string,
    row: Observation,
    context?: {
      probe?: Probe
      streamed?: boolean
      browser?: BrowserContextMeta
    }
  ) {
    const probe = context?.probe
    const browser = context?.browser
    if (original) {
      const before = original.observations[observations.length]
      const rawFields = Object.keys(row).filter(
        (key) => row[key] !== before[key]
      )
      const fields: string[] = []
      let sawPreviewMetaDiff = false
      for (const key of rawFields) {
        if (metaKeys.has(key)) sawPreviewMetaDiff = true
        else fields.push(key)
      }
      if (sawPreviewMetaDiff) {
        const metaResult = comparePreviewMetadata(before, row)
        if (metaResult === 'mismatch') fields.push('previewMetadata')
        else if (metaResult === 'additive' && probe)
          frameworkChanges.additiveMetadata.add(probe.path)
      }
      // Gaining visible HTML 404 body text (0 -> 1) where baseline rendered an
      // empty client shell is an improvement, not a regression. Losing text
      // (1 -> 0) remains a hard failure.
      if (
        before.status === 404 &&
        row.status === 404 &&
        row.type === 'text/html' &&
        before.has404Text === 0 &&
        row.has404Text === 1
      ) {
        const has404Idx = fields.indexOf('has404Text')
        if (has404Idx !== -1) fields.splice(has404Idx, 1)
        if (!hasCustomPages404) {
          const uiIdx = fields.indexOf('notFoundUI')
          if (uiIdx !== -1) fields.splice(uiIdx, 1)
        }
      }
      const cacheIndex = fields.indexOf('cacheControl')
      const movedOffPages = probe ? !retainedRoutes?.has(probe.route) : false
      // Pages Automatic Static Optimization (.html) omits Cache-Control, while
      // static App Router pages emit s-maxage=31536000. Report it explicitly.
      const isStaticCacheUpgrade =
        config.cacheComponents === true &&
        probe !== undefined &&
        !probe.preview &&
        !probe.negative &&
        movedOffPages &&
        autoStatic.has(probe.route) &&
        before.status === 200 &&
        row.status === 200 &&
        before.type === 'text/html' &&
        row.type === 'text/html' &&
        before.cacheControl === null &&
        row.cacheControl === 's-maxage=31536000'
      if (cacheIndex !== -1 && isStaticCacheUpgrade) {
        fields.splice(cacheIndex, 1)
        frameworkChanges.staticCacheHeaders.add(probe.path)
      }
      // Pages `fallback: true` dynamic routes serve uncached fallback shells on
      // un-prerendered paths while App Router + Cache Components serves full
      // ISR HTML with its shared s-maxage policy. Restrict strictly to baseline
      // `fallback: true` routes so private SSR routes never become cached.
      const isFallbackCacheUpgrade =
        config.cacheComponents === true &&
        probe !== undefined &&
        !probe.preview &&
        !probe.negative &&
        movedOffPages &&
        fallbackTrue.has(probe.route) &&
        before.status === 200 &&
        row.status === 200 &&
        before.type === 'text/html' &&
        row.type === 'text/html' &&
        before.cacheControl === PRIVATE_NO_STORE &&
        typeof row.cacheControl === 'string' &&
        SHARED_CACHE_RE.test(row.cacheControl)
      if (isFallbackCacheUpgrade) {
        const fbCacheIdx = fields.indexOf('cacheControl')
        if (fbCacheIdx !== -1) {
          fields.splice(fbCacheIdx, 1)
          frameworkChanges.fallbackCacheHeaders.add(probe.path)
        }
      }
      // Pages `getServerSideProps` redirects omit X-Powered-By/Content-Type and
      // emit private no-store, whereas App Router `redirect()` preserves the
      // exact 3xx status and Location while adding framework metadata headers.
      if (
        config.cacheComponents === true &&
        probe !== undefined &&
        !probe.preview &&
        movedOffPages &&
        typeof before.status === 'number' &&
        REDIRECT_STATUSES.has(before.status) &&
        row.status === before.status &&
        row.location === before.location &&
        row.slashRedirect === before.slashRedirect &&
        fields.length > 0 &&
        fields.every(
          (key) =>
            key === 'poweredBy' || key === 'cacheControl' || key === 'type'
        ) &&
        (row.cacheControl === before.cacheControl ||
          row.cacheControl === 's-maxage=31536000' ||
          row.cacheControl === PRIVATE_NO_STORE) &&
        (row.type === before.type || row.type === 'text/html')
      ) {
        frameworkChanges.redirectHeaders.add(probe.path)
        observations.push(row)
        return
      }
      // Pages i18n strips `defaultLocale` before trailing-slash normalization
      // (`/en/` -> 200, `/en/foo/` -> 308 `/foo`). App Router trailing-slash
      // normalization runs before rewrites/proxy (`/en/` -> 308 `/en`,
      // `/en/foo/` -> 308 `/en/foo`). Classify only exact default-locale
      // trailing-slash variants when the destination itself matches baseline.
      if (
        defaultLocaleLower &&
        probe !== undefined &&
        !probe.preview &&
        !probe.language &&
        !probe.negative &&
        movedOffPages &&
        probe.localePrefix?.toLowerCase() === defaultLocaleLower
      ) {
        const queryIdx = probe.path.indexOf('?')
        const pathname =
          queryIdx === -1 ? probe.path : probe.path.slice(0, queryIdx)
        const query = queryIdx === -1 ? '' : probe.path.slice(queryIdx)
        if (pathname.endsWith('/')) {
          const stripped = pathname.slice(0, -1)
          const prefixSeg = `/${probe.localePrefix}`
          if (
            stripped === prefixSeg &&
            before.status === 200 &&
            row.status === 308 &&
            row.slashRedirect === 1
          ) {
            pendingDefaultLocaleRootSlash.push({
              path: probe.path,
              strippedPath: stripped + query,
              sample,
              fields,
              statusDiff: `${before.status} -> ${row.status}`,
            })
            observations.push(row)
            return
          }
          if (
            stripped.startsWith(prefixSeg + '/') &&
            before.status === 308 &&
            row.status === 308 &&
            row.slashRedirect === 1 &&
            fields.length > 0 &&
            fields.every(
              (key) => key === 'slashRedirect' || key === 'location'
            ) &&
            before.location ===
              fingerprint(basePath + stripped.slice(prefixSeg.length) + query)
          ) {
            frameworkChanges.defaultLocaleSlashRedirects.add(probe.path)
            observations.push(row)
            return
          }
        }
      }
      if (probe && !probe.preview && !probe.language && !probe.negative) {
        const cleanNow = row.status === 200 && fields.length === 0
        const prevClean = ordinaryPathClean.get(probe.path)
        ordinaryPathClean.set(
          probe.path,
          prevClean === undefined ? cleanNow : prevClean && cleanNow
        )
        const ok =
          row.status === 200 &&
          ((typeof before.cacheControl === 'string' &&
            SHARED_CACHE_RE.test(before.cacheControl) &&
            row.cacheControl === before.cacheControl) ||
            isStaticCacheUpgrade ||
            isFallbackCacheUpgrade)
        const prev = ordinaryPolicyOk.get(probe.path)
        ordinaryPolicyOk.set(probe.path, prev === undefined ? ok : prev && ok)
        if (
          config.cacheComponents === true &&
          !newEmptyShells.has(probe.route) &&
          before.status === 200 &&
          row.status === 200 &&
          before.cacheControl === PRIVATE_NO_STORE &&
          row.cacheControl === PRIVATE_NO_STORE &&
          context?.streamed &&
          fields.length === 0
        ) {
          streamedVisits.set(
            probe.path,
            (streamedVisits.get(probe.path) ?? 0) + 1
          )
        }
      }
      // Cache Components bypasses static output for HTML-limited previews so
      // blocking head metadata resolves. Require both visits + ordinary match.
      if (
        probe?.preview &&
        config.cacheComponents === true &&
        fields.length === 1 &&
        fields[0] === 'cacheControl' &&
        row.status === 200 &&
        before.status === 200 &&
        row.previewTags !== null &&
        row.cacheControl === PRIVATE_NO_STORE &&
        ((typeof before.cacheControl === 'string' &&
          SHARED_CACHE_RE.test(before.cacheControl)) ||
          (before.cacheControl === null &&
            movedOffPages &&
            autoStatic.has(probe.route)))
      ) {
        pendingPreviewBypass.push({ path: probe.path, sample })
        observations.push(row)
        return
      }
      // Hybrid migrations turn cross-router hard loads (1 -> 0) into soft SPA
      // navigations when both ends now live on App Router. Soft -> hard (0 -> 1)
      // remains a hard failure.
      if (
        browser?.step &&
        inventory.appPages.length > 0 &&
        before.documentNavigation === 1 &&
        row.documentNavigation === 0 &&
        before.status === 200 &&
        row.status === null &&
        fields.length > 0 &&
        fields.every((key) => key === 'documentNavigation' || key === 'status')
      ) {
        frameworkChanges.upgradedNavigations.add(sample)
        observations.push(row)
        return
      }
      // PPR streamed SSR routes deliver the exact $RC-resolved HTML over HTTP
      // and match completely when JS runs; JS-off browsers show only the shell.
      if (browser && !browser.step) {
        if (
          !browser.javaScriptEnabled &&
          config.cacheComponents === true &&
          streamedPaths.has(browser.path) &&
          fields.length > 0 &&
          fields.every((key) => bodyKeys.has(key))
        ) {
          pendingStreamedBrowser.set(browser.caseIndex, {
            path: browser.path,
            sample,
            fields,
          })
          observations.push(row)
          return
        }
        if (browser.javaScriptEnabled) {
          const pending = pendingStreamedBrowser.get(browser.caseIndex)
          if (pending) {
            pendingStreamedBrowser.delete(browser.caseIndex)
            if (fields.length === 0) {
              frameworkChanges.streamedRoutes.add(pending.path)
            } else {
              changes.push({ sample: pending.sample, fields: pending.fields })
            }
          }
        }
      }
      if (fields.length)
        changes.push({
          sample,
          fields,
          ...(fields.includes('status')
            ? { status: `${before.status} -> ${row.status}` }
            : {}),
        })
    }
    observations.push(row)
  }
  const served = new Set<string>()
  let matchedDeployment = false
  for (const [index, probe] of probes.entries()) {
    for (const visit of ['first', 'repeat']) {
      const { deployment, streamed, row } = await observe(
        origin,
        basePath,
        probe
      )
      if (baseline && probe.route === '/404' && !row.notFoundUI) {
        throw new Error(
          'notFoundPath must directly return an HTML 404 on both visits.'
        )
      }
      // With deploymentId, separate releases can have identical BUILD_ID and
      // _buildManifest.js. Check the serving HTML against *this* build, not
      // the original release, and do not persist the deployment identifier.
      if (config.deploymentId && deployment) {
        if (deployment !== config.deploymentId)
          throw new Error(
            'Local server deployment ID does not match the selected build.'
          )
        matchedDeployment = true
      }
      if (
        row.status === 404 &&
        !probe.preview &&
        visit === 'first' &&
        untested.get(probe.route)?.has(probe.path.replace(/\/$/, '') || '/')
      )
        untested.delete(probe.route)
      if (Number(row.status) >= 500)
        throw new Error(
          `Server error for ${probe.route} (sample ${index + 1}).`
        )
      if (
        Number(row.status) < 400 &&
        !row.slashRedirect &&
        (!probe.localePrefix || Number(row.status) < 300) &&
        !probe.language &&
        !probe.preview &&
        !probe.negative
      ) {
        served.add(probe.route)
        const types = routeContentTypes.get(probe.route) ?? new Set()
        types.add(typeof row.type === 'string' ? row.type : null)
        routeContentTypes.set(probe.route, types)
      }
      const variant = probe.language
        ? `Accept-Language: ${probe.language}${probe.cookie ? ' with conflicting locale cookie' : ''}`
        : `${probe.preview ? 'preview ' : ''}${(basePath + probe.path).split('?')[0]}`
      record(`${probe.route} #${index + 1} ${variant} ${visit}`, row, {
        probe,
        streamed,
      })
    }
  }
  if (original) {
    const byPath = new Map<string, string[]>()
    for (const entry of pendingPreviewBypass) {
      const list = byPath.get(entry.path) ?? []
      list.push(entry.sample)
      byPath.set(entry.path, list)
    }
    for (const [path, samples] of byPath) {
      if (
        samples.length === 2 &&
        ordinaryPolicyOk.get(path) === true &&
        !newEmptyShells.size &&
        !configChanges.length
      ) {
        frameworkChanges.previewCacheBypass.add(path)
      } else {
        for (const sample of samples) {
          changes.push({ sample, fields: ['cacheControl'] })
        }
      }
    }
    for (const entry of pendingDefaultLocaleRootSlash) {
      if (ordinaryPathClean.get(entry.strippedPath) === true) {
        frameworkChanges.defaultLocaleSlashRedirects.add(entry.path)
      } else {
        changes.push({
          sample: entry.sample,
          fields: entry.fields,
          status: entry.statusDiff,
        })
      }
    }
    for (const [path, count] of streamedVisits) {
      if (count === 2) streamedPaths.add(path)
    }
  }
  if (config.deploymentId && !matchedDeployment)
    throw new Error(
      'Could not verify the deployment ID. Include an HTML page from the selected build.'
    )
  if (untested.size)
    throw new Error(
      `Expected an unlisted 404 for fallback: false routes: ${[...untested.keys()].join(', ')}`
    )
  const allowedReadOnlyPosts = new Set(
    (plan.allowReadOnlyPosts ?? []).map((p) => basePath + p)
  )
  if (plan.browser.length) {
    await observeBrowser(
      origin,
      basePath,
      config.assetPrefix ?? '',
      plan.browser,
      allowedReadOnlyPosts,
      (sample, row, browser) => {
        if (
          baseline &&
          ((browser?.selector !== null && row.text === null) ||
            row.errors ||
            row.blockedWrites)
        )
          throw new Error(
            `${sample} needs a visible target without page errors or blocked writes.`
          )
        record(sample, row, { browser })
      }
    )
  }
  if (original) {
    for (const pending of pendingStreamedBrowser.values()) {
      changes.push({ sample: pending.sample, fields: pending.fields })
    }
  }
  if (plan.freshness) {
    await observeFreshness(
      origin,
      basePath,
      plan.freshness,
      original?.observations.slice(observations.length),
      (sample, row) => record(sample, row)
    )
  }
  if (observations.length !== expectedLength)
    throw new Error('Incomplete replay.')
  await checkBuild()
  const nonHtmlRoutes = baseline
    ? [...routeContentTypes.entries()]
        .filter(([, types]) => types.size > 0 && !types.has('text/html'))
        .map(([route]) => route)
    : (original?.nonHtmlRoutes ?? [])
  if (baseline) {
    for (const { route } of inventory.pages) {
      if (!served.has(route))
        throw new Error(`No successful baseline sample for ${route}.`)
    }
    writeFileSync(
      file,
      JSON.stringify({
        plan: planId,
        buildId,
        settings,
        observations,
        emptyShells: [...emptyShells.keys()],
        autoStaticRoutes,
        fallbackTrueRoutes,
        nonHtmlRoutes,
      }),
      { flag: 'wx', mode: 0o600 }
    )
  }
  return {
    buildId,
    baselineBuildId: original?.buildId,
    nonHtmlRoutes,
    previewCacheOnly:
      frameworkChanges.previewCacheBypass.size > 0 &&
      changes.length === 0 &&
      !newEmptyShells.size &&
      !configChanges.length,
    frameworkChanges: {
      staticCacheHeaders: [...frameworkChanges.staticCacheHeaders],
      fallbackCacheHeaders: [...frameworkChanges.fallbackCacheHeaders],
      defaultLocaleSlashRedirects: [
        ...frameworkChanges.defaultLocaleSlashRedirects,
      ],
      redirectHeaders: [...frameworkChanges.redirectHeaders],
      previewCacheBypass: [...frameworkChanges.previewCacheBypass],
      streamedRoutes: [...frameworkChanges.streamedRoutes],
      upgradedNavigations: [...frameworkChanges.upgradedNavigations],
      additiveMetadata: [...frameworkChanges.additiveMetadata],
    },
    newEmptyShells: [...newEmptyShells],
    configChanges,
    httpRequests: probes.length * 2,
    browserChecks: plan.browser.length * 2,
    interactionChecks,
    freshnessChecks,
    changes,
  }
}
