import type { Rewrite } from '../lib/load-custom-routes'
import type { RouteMatchFn } from '../shared/lib/router/utils/route-matcher'
import type { NextConfig } from './config'
import type { BaseNextRequest } from './base-http'
import type { NextUrlWithParsedQuery } from './request-meta'
import type { ParsedUrlQuery } from 'querystring'

import { normalizeLocalePath } from '../shared/lib/i18n/normalize-locale-path'
import { getPathMatch } from '../shared/lib/router/utils/path-match'
import { getNamedRouteRegex } from '../shared/lib/router/utils/route-regex'
import { getRouteMatcher } from '../shared/lib/router/utils/route-matcher'
import {
  matchHas,
  prepareDestination,
} from '../shared/lib/router/utils/prepare-destination'
import { removeTrailingSlash } from '../shared/lib/router/utils/remove-trailing-slash'
import { removePathPrefix } from '../shared/lib/router/utils/remove-path-prefix'
import { normalizeRscURL } from '../shared/lib/router/utils/app-paths'
import {
  NEXT_CACHE_REVALIDATE_TAG_TOKEN_HEADER,
  NEXT_CACHE_REVALIDATED_TAGS_HEADER,
  NEXT_INTERCEPTION_MARKER_PREFIX,
  NEXT_QUERY_PARAM_PREFIX,
} from '../lib/constants'
import { normalizeNextQueryParam } from './web/utils'
import type { IncomingHttpHeaders, IncomingMessage } from 'http'
import { decodeQueryPathParameter } from './lib/decode-query-path-parameter'
import type { DeepReadonly } from '../shared/lib/deep-readonly'
import { parseReqUrl } from '../lib/url'
import { formatUrl } from '../shared/lib/router/utils/format-url'

function filterInternalQuery(
  query: Record<string, undefined | string | string[]>,
  paramKeys: string[]
) {
  // this is used to pass query information in rewrites
  // but should not be exposed in final query
  delete query['nextInternalLocale']

  for (const key in query) {
    const isNextQueryPrefix =
      key !== NEXT_QUERY_PARAM_PREFIX && key.startsWith(NEXT_QUERY_PARAM_PREFIX)

    const isNextInterceptionMarkerPrefix =
      key !== NEXT_INTERCEPTION_MARKER_PREFIX &&
      key.startsWith(NEXT_INTERCEPTION_MARKER_PREFIX)

    if (
      isNextQueryPrefix ||
      isNextInterceptionMarkerPrefix ||
      paramKeys.includes(key)
    ) {
      delete query[key]
    }
  }
}

const SIMPLE_CDN_PATHNAME_RE = /^\/[A-Za-z0-9\-._~:@!$&'()*+,;=[\]/]*$/
// Characters emitted unescaped by `URLSearchParams.prototype.toString()`
// (RFC 3986 / application/x-www-form-urlencoded safe set). Any kept query part
// outside this set (e.g. `[id]`, spaces, `%`, `+`, or valueless `key` without `=`)
// falls back to `parseReqUrl` + `formatUrl` so escaping matches identically.
const SIMPLE_CDN_QUERY_PART_RE = /^[A-Za-z0-9\-_.*]+=[A-Za-z0-9\-_.*]*$/

export function normalizeCdnUrl(
  req: BaseNextRequest | IncomingMessage,
  paramKeys: string[]
) {
  const url = req.url
  if (!url) return url
  const qIdx = url.indexOf('?')
  if (qIdx === -1) {
    if (
      SIMPLE_CDN_PATHNAME_RE.test(url) &&
      !url.includes('//') &&
      !url.includes('/.')
    ) {
      return
    }
  } else {
    const pathname = url.slice(0, qIdx)
    // Fast path for clean relative URLs with unescaped ASCII query strings
    // (avoids node:url parse + formatUrl on every dynamic route `?nxtP...` strip).
    if (
      SIMPLE_CDN_PATHNAME_RE.test(pathname) &&
      !pathname.includes('//') &&
      !pathname.includes('/.')
    ) {
      const queryStr = url.slice(qIdx + 1)
      if (!queryStr) {
        req.url = pathname
        return
      }
      if (!queryStr.includes('#')) {
        const parts = queryStr.split('&')
        let kept: string[] | undefined
        let modified = false
        let canUseFastPath = true
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i]
          const eqIdx = part.indexOf('=')
          const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx)
          // Fall back to full parse if the key itself is percent-encoded.
          if (rawKey.includes('%') || rawKey.includes('+')) {
            canUseFastPath = false
            break
          }
          const shouldDrop =
            rawKey === 'nextInternalLocale' ||
            (rawKey.length > NEXT_QUERY_PARAM_PREFIX.length &&
              rawKey.startsWith(NEXT_QUERY_PARAM_PREFIX)) ||
            (rawKey.length > NEXT_INTERCEPTION_MARKER_PREFIX.length &&
              rawKey.startsWith(NEXT_INTERCEPTION_MARKER_PREFIX)) ||
            (paramKeys.length > 0 && paramKeys.includes(rawKey))
          if (shouldDrop) {
            if (!modified) {
              modified = true
              kept = parts.slice(0, i)
            }
          } else {
            if (!SIMPLE_CDN_QUERY_PART_RE.test(part)) {
              canUseFastPath = false
              break
            }
            if (modified) {
              kept!.push(part)
            }
          }
        }
        if (canUseFastPath) {
          if (!modified) return
          req.url =
            kept!.length === 0 ? pathname : `${pathname}?${kept!.join('&')}`
          return
        }
      }
    }
  }

  // make sure to normalize req.url from CDNs to strip dynamic and rewrite
  // params from the query which are added during routing
  const _parsedUrl = parseReqUrl(url)

  // we can't normalize if we can't parse
  if (!_parsedUrl) {
    return req.url
  }
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  delete (_parsedUrl as any).search
  filterInternalQuery(_parsedUrl.query, paramKeys)

  req.url = formatUrl(_parsedUrl)
}

type PrecomputedGroupMeta = {
  key: string
  optional: boolean
  repeat: boolean
  builtParam: string
  defaultValue: string | string[] | undefined
}

function buildPrecomputedGroupMeta(
  defaultRouteRegex: ReturnType<typeof getNamedRouteRegex>,
  defaultRouteMatches: ParsedUrlQuery | undefined
): PrecomputedGroupMeta[] {
  const keys = Object.keys(defaultRouteRegex.groups)
  const result: PrecomputedGroupMeta[] = new Array(keys.length)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    const { optional, repeat } = defaultRouteRegex.groups[key]
    let builtParam = `[${repeat ? '...' : ''}${key}]`
    if (optional) builtParam = `[${builtParam}]`
    result[i] = {
      key,
      optional,
      repeat,
      builtParam,
      defaultValue: defaultRouteMatches?.[key],
    }
  }
  return result
}

function isDefaultValueMatch(
  candidateValue: string | undefined,
  defaultValue: string
): boolean {
  if (!candidateValue) {
    return false
  }
  // Fast path: plain non-RSC, non-percent-encoded value (99.9% of dynamic params).
  if (
    !candidateValue.includes('%') &&
    !candidateValue.includes('.rsc') &&
    !candidateValue.includes('+')
  ) {
    return candidateValue === defaultValue
  }

  let normalizedCandidateValue = normalizeRscURL(candidateValue)
  for (let i = 0; i < 3; i++) {
    if (normalizedCandidateValue === defaultValue) {
      return true
    }

    const decodedCandidateValue = decodeQueryPathParameter(
      normalizedCandidateValue
    )

    if (decodedCandidateValue === normalizedCandidateValue) {
      break
    }

    normalizedCandidateValue = decodedCandidateValue
  }

  return false
}

export function interpolateDynamicPath(
  pathname: string,
  params: ParsedUrlQuery,
  defaultRouteRegex?: ReturnType<typeof getNamedRouteRegex> | undefined,
  groupMeta?: PrecomputedGroupMeta[]
) {
  if (!defaultRouteRegex) return pathname

  const metas =
    groupMeta ?? buildPrecomputedGroupMeta(defaultRouteRegex, undefined)
  for (let i = 0; i < metas.length; i++) {
    const { key: param, optional, builtParam } = metas[i]

    let paramValue: string
    const value = params[param]

    if (Array.isArray(value)) {
      paramValue = value.map((v) => v && encodeURIComponent(v)).join('/')
    } else if (value) {
      paramValue = encodeURIComponent(value)
    } else {
      paramValue = ''
    }

    if (paramValue || optional) {
      pathname = pathname.replaceAll(builtParam, paramValue)
    }
  }

  return pathname
}

export function normalizeDynamicRouteParams(
  query: ParsedUrlQuery,
  defaultRouteRegex: ReturnType<typeof getNamedRouteRegex>,
  defaultRouteMatches: ParsedUrlQuery,
  ignoreMissingOptional: boolean,
  groupMeta?: PrecomputedGroupMeta[]
) {
  const metas =
    groupMeta ??
    buildPrecomputedGroupMeta(defaultRouteRegex, defaultRouteMatches)
  const params: ParsedUrlQuery = {}

  for (let i = 0; i < metas.length; i++) {
    const { key, optional: isOptional, repeat, defaultValue } = metas[i]
    let value: string | string[] | undefined = query[key]

    if (typeof value === 'string') {
      if (value.includes('.rsc')) {
        value = normalizeRscURL(value)
      }
    } else if (Array.isArray(value)) {
      value = value.map(normalizeRscURL)
    }

    const isDefaultValue = Array.isArray(defaultValue)
      ? defaultValue.some((defaultVal) =>
          Array.isArray(value)
            ? value.some((val) => isDefaultValueMatch(val, defaultVal))
            : isDefaultValueMatch(value, defaultVal)
        )
      : Array.isArray(value)
        ? value.some((val) => isDefaultValueMatch(val, defaultValue as string))
        : isDefaultValueMatch(value, defaultValue as string)

    if (
      isDefaultValue ||
      (typeof value === 'undefined' && !(isOptional && ignoreMissingOptional))
    ) {
      return { params: {}, hasValidParams: false }
    }

    if (
      isOptional &&
      (!value ||
        (Array.isArray(value) &&
          value.length === 1 &&
          (value[0] === 'index' || value[0] === `[[...${key}]]`)) ||
        value === 'index' ||
        value === `[[...${key}]]`)
    ) {
      value = undefined
      delete query[key]
    }

    if (value && typeof value === 'string' && repeat) {
      value = value.split('/')
    }

    if (value) {
      params[key] = value
    }
  }

  return {
    params,
    hasValidParams: true,
  }
}

export function getServerUtils({
  page,
  i18n,
  basePath,
  rewrites,
  pageIsDynamic,
  trailingSlash,
  caseSensitive,
}: {
  page: string
  i18n?: NextConfig['i18n']
  basePath: string
  rewrites: DeepReadonly<{
    fallback?: ReadonlyArray<Rewrite>
    afterFiles?: ReadonlyArray<Rewrite>
    beforeFiles?: ReadonlyArray<Rewrite>
  }>
  pageIsDynamic: boolean
  trailingSlash?: boolean
  caseSensitive: boolean
}) {
  let defaultRouteRegex: ReturnType<typeof getNamedRouteRegex> | undefined
  let dynamicRouteMatcher: RouteMatchFn | undefined
  let defaultRouteMatches: ParsedUrlQuery | undefined
  let precomputedGroupMeta: PrecomputedGroupMeta[] | undefined

  if (pageIsDynamic) {
    defaultRouteRegex = getNamedRouteRegex(page, {
      prefixRouteKeys: false,
    })
    dynamicRouteMatcher = getRouteMatcher(defaultRouteRegex)
    defaultRouteMatches = dynamicRouteMatcher(page) as ParsedUrlQuery
    precomputedGroupMeta = buildPrecomputedGroupMeta(
      defaultRouteRegex,
      defaultRouteMatches
    )
  }

  const hasRewrites = Boolean(
    rewrites.beforeFiles?.length ||
    rewrites.afterFiles?.length ||
    rewrites.fallback?.length
  )
  const rewriteMatchers = hasRewrites
    ? new Map<DeepReadonly<Rewrite>, ReturnType<typeof getPathMatch>>()
    : undefined

  function getRewriteMatcher(rewrite: DeepReadonly<Rewrite>) {
    let matcher = rewriteMatchers!.get(rewrite)
    if (!matcher) {
      matcher = getPathMatch(rewrite.source + (trailingSlash ? '(/)?' : ''), {
        removeUnnamedParams: true,
        strict: true,
        sensitive: !!caseSensitive,
      })
      rewriteMatchers!.set(rewrite, matcher)
    }
    return matcher
  }

  function handleRewrites(
    req: BaseNextRequest | IncomingMessage,
    parsedUrl: DeepReadonly<NextUrlWithParsedQuery>
  ) {
    if (!hasRewrites) {
      return {
        rewriteParams: {} as Record<string, string>,
        rewrittenParsedUrl: {
          ...parsedUrl,
          query: { ...parsedUrl.query },
        } as NextUrlWithParsedQuery,
      }
    }

    // Here we deep clone the parsedUrl to avoid mutating the original. We also
    // cast this to a mutable type so we can mutate it within this scope.
    const sourceQuery = parsedUrl.query
    const clonedQuery: ParsedUrlQuery =
      sourceQuery != null && Object.getPrototypeOf(sourceQuery) === null
        ? Object.create(null)
        : {}
    if (sourceQuery != null) {
      for (const key of Object.keys(sourceQuery)) {
        const value = sourceQuery[key]
        const clonedValue = Array.isArray(value)
          ? value.slice()
          : (value as string | undefined)
        if (key === '__proto__') {
          Object.defineProperty(clonedQuery, key, {
            value: clonedValue,
            writable: true,
            enumerable: true,
            configurable: true,
          })
        } else {
          clonedQuery[key] = clonedValue
        }
      }
    }
    const rewrittenParsedUrl = {
      ...parsedUrl,
      query: clonedQuery,
    } as NextUrlWithParsedQuery
    const rewriteParams: Record<string, string> = {}
    let fsPathname = rewrittenParsedUrl.pathname

    const matchesPage = () => {
      const fsPathnameNoSlash = removeTrailingSlash(fsPathname || '')
      return (
        fsPathnameNoSlash === removeTrailingSlash(page) ||
        dynamicRouteMatcher?.(fsPathnameNoSlash)
      )
    }

    const checkRewrite = (rewrite: DeepReadonly<Rewrite>): boolean => {
      const matcher = getRewriteMatcher(rewrite)

      if (!rewrittenParsedUrl.pathname) return false

      let params = matcher(rewrittenParsedUrl.pathname)

      if ((rewrite.has || rewrite.missing) && params) {
        const hasParams = matchHas(
          req,
          rewrittenParsedUrl.query,
          rewrite.has as Rewrite['has'],
          rewrite.missing as Rewrite['missing']
        )

        if (hasParams) {
          Object.assign(params, hasParams)
        } else {
          params = false
        }
      }

      if (params) {
        const { parsedDestination, destQuery } = prepareDestination({
          appendParamsToQuery: true,
          destination: rewrite.destination,
          params: params,
          query: rewrittenParsedUrl.query,
        })

        // if the rewrite destination is external break rewrite chain
        if (parsedDestination.protocol) {
          return true
        }

        Object.assign(rewriteParams, destQuery, params)
        Object.assign(rewrittenParsedUrl.query, parsedDestination.query)
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        delete (parsedDestination as any).query

        Object.assign(rewrittenParsedUrl, parsedDestination)

        fsPathname = rewrittenParsedUrl.pathname
        if (!fsPathname) return false

        if (basePath) {
          fsPathname = removePathPrefix(fsPathname, basePath)
        }

        if (i18n) {
          const result = normalizeLocalePath(fsPathname, i18n.locales)
          fsPathname = result.pathname
          rewrittenParsedUrl.query.nextInternalLocale =
            result.detectedLocale || params.nextInternalLocale
        }

        if (fsPathname === page) {
          return true
        }

        if (pageIsDynamic && dynamicRouteMatcher) {
          const dynamicParams = dynamicRouteMatcher(fsPathname)
          if (dynamicParams) {
            rewrittenParsedUrl.query = {
              ...rewrittenParsedUrl.query,
              ...dynamicParams,
            }
            return true
          }
        }
      }

      return false
    }

    for (const rewrite of rewrites.beforeFiles || []) {
      checkRewrite(rewrite)
    }

    if (fsPathname !== page) {
      let finished = false

      for (const rewrite of rewrites.afterFiles || []) {
        finished = checkRewrite(rewrite)
        if (finished) break
      }

      if (!finished && !matchesPage()) {
        for (const rewrite of rewrites.fallback || []) {
          finished = checkRewrite(rewrite)
          if (finished) break
        }
      }
    }

    return { rewriteParams, rewrittenParsedUrl }
  }

  function getParamsFromRouteMatches(routeMatchesHeader: string) {
    // If we don't have a default route regex, we can't get params from route
    // matches
    if (!defaultRouteRegex) return null

    const { groups, routeKeys } = defaultRouteRegex

    const matcher = getRouteMatcher({
      re: {
        // Simulate a RegExp match from the \`req.url\` input
        exec: (str: string) => {
          // Normalize all the prefixed query params.
          const obj: Record<string, string> = Object.fromEntries(
            new URLSearchParams(str)
          )
          for (const [key, value] of Object.entries(obj)) {
            const normalizedKey = normalizeNextQueryParam(key)
            if (!normalizedKey) continue

            obj[normalizedKey] = value
            delete obj[key]
          }

          // Use all the named route keys.
          const result = {} as RegExpExecArray
          for (const keyName of Object.keys(routeKeys)) {
            const paramName = routeKeys[keyName]

            // If this param name is not a valid parameter name, then skip it.
            if (!paramName) continue

            const group = groups[paramName]
            const value = obj[keyName]

            // When we're missing a required param, we can't match the route.
            if (!group.optional && !value) return null

            result[group.pos] = value
          }

          return result
        },
      },
      groups,
    })

    const routeMatches = matcher(routeMatchesHeader)
    if (!routeMatches) return null

    return routeMatches
  }

  function normalizeQueryParams(
    query: Record<string, string | string[] | undefined>,
    routeParamKeys: Set<string>
  ) {
    // this is used to pass query information in rewrites
    // but should not be exposed in final query
    if ('nextInternalLocale' in query) {
      delete query['nextInternalLocale']
    }

    let hasPrefixedKey = false
    for (const key in query) {
      if (
        key.charCodeAt(0) === 110 /* 'n' */ &&
        normalizeNextQueryParam(key) !== null
      ) {
        hasPrefixedKey = true
        break
      }
    }
    if (!hasPrefixedKey) return

    // Snapshot entries before mutating so overlapping keys like
    // `{ nxtPnxtPid: 'search', nxtPid: 'actual' }` preserve later source values.
    for (const [key, value] of Object.entries(query)) {
      const normalizedKey =
        key.charCodeAt(0) === 110 /* 'n' */
          ? normalizeNextQueryParam(key)
          : null
      if (!normalizedKey) continue

      // Remove the prefixed key from the query params because we want
      // to consume it for the dynamic route matcher.
      delete query[key]
      routeParamKeys.add(normalizedKey)

      if (typeof value === 'undefined') continue

      if (Array.isArray(value)) {
        query[normalizedKey] = value.map((v) =>
          v.includes('%') ? decodeQueryPathParameter(v) : v
        )
      } else {
        query[normalizedKey] = value.includes('%')
          ? decodeQueryPathParameter(value)
          : value
      }
    }
  }

  return {
    handleRewrites,
    defaultRouteRegex,
    dynamicRouteMatcher,
    defaultRouteMatches,
    normalizeQueryParams,
    getParamsFromRouteMatches,
    /**
     * Normalize dynamic route params.
     *
     * @param query - The query params to normalize.
     * @param ignoreMissingOptional - Whether to ignore missing optional params.
     * @returns The normalized params and whether they are valid.
     */
    normalizeDynamicRouteParams: (
      query: ParsedUrlQuery,
      ignoreMissingOptional: boolean
    ) => {
      if (!defaultRouteRegex || !defaultRouteMatches) {
        return { params: {}, hasValidParams: false }
      }

      return normalizeDynamicRouteParams(
        query,
        defaultRouteRegex,
        defaultRouteMatches,
        ignoreMissingOptional,
        precomputedGroupMeta
      )
    },

    normalizeCdnUrl: (
      req: BaseNextRequest | IncomingMessage,
      paramKeys: string[]
    ) => normalizeCdnUrl(req, paramKeys),

    interpolateDynamicPath: (
      pathname: string,
      params: Record<string, undefined | string | string[]>
    ) =>
      interpolateDynamicPath(
        pathname,
        params,
        defaultRouteRegex,
        precomputedGroupMeta
      ),

    filterInternalQuery: (query: ParsedUrlQuery, paramKeys: string[]) =>
      filterInternalQuery(query, paramKeys),
  }
}

export function getPreviouslyRevalidatedTags(
  headers: IncomingHttpHeaders,
  previewModeId: string | undefined
): string[] {
  return typeof headers[NEXT_CACHE_REVALIDATED_TAGS_HEADER] === 'string' &&
    headers[NEXT_CACHE_REVALIDATE_TAG_TOKEN_HEADER] === previewModeId
    ? headers[NEXT_CACHE_REVALIDATED_TAGS_HEADER].split(',')
    : []
}
