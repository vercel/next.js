import type { RouteHas } from './types'

/**
 * Checks if a value matches the condition.
 * If conditionValue is undefined, returns the key's value if it exists.
 * If conditionValue is defined, it can be a regex string or a direct match.
 */
function matchesCondition(
  actualValue: string | undefined,
  conditionValue: string | undefined
): {
  matched: boolean
  capturedValue?: string
  namedCaptures?: Record<string, string>
} {
  if (actualValue === undefined) {
    return { matched: false }
  }

  // If no value condition is specified, match if key exists and return its value
  if (conditionValue === undefined) {
    return { matched: true, capturedValue: actualValue }
  }

  // Try to match as regex first
  try {
    const exactRegex = new RegExp(`^(?:${conditionValue})$`)
    const fallbackRegex = new RegExp(conditionValue)
    const match =
      actualValue.match(exactRegex) ?? actualValue.match(fallbackRegex)
    if (match) {
      const namedCaptures: Record<string, string> = {}
      if (match.groups) {
        for (const [key, value] of Object.entries(match.groups)) {
          if (typeof value === 'string' && value.length > 0) {
            namedCaptures[key] = value
          }
        }
      }
      return {
        matched: true,
        capturedValue: match[0],
        ...(Object.keys(namedCaptures).length > 0 ? { namedCaptures } : {}),
      }
    }
  } catch (e) {
    // Not a valid regex, fall through to direct match
  }

  // Direct string match
  if (actualValue === conditionValue) {
    return { matched: true, capturedValue: actualValue }
  }

  return { matched: false }
}

/**
 * Extracts the value for a RouteHas condition from the request context
 */
function getConditionValue(
  condition: RouteHas,
  url: URL,
  headers: Headers
): string | undefined {
  switch (condition.type) {
    case 'header':
      return headers.get(condition.key) || undefined
    case 'cookie': {
      const cookieHeader = headers.get('cookie')
      if (!cookieHeader) return undefined

      // Parse cookies
      const cookies = cookieHeader.split(';').reduce(
        (acc, cookie) => {
          const [key, ...valueParts] = cookie.trim().split('=')
          if (key) {
            acc[key] = valueParts.join('=')
          }
          return acc
        },
        {} as Record<string, string>
      )

      return cookies[condition.key]
    }
    case 'query':
      return url.searchParams.get(condition.key) || undefined
    case 'host':
      return url.hostname
    default:
      return ''
  }
}

/**
 * How a condition on a query key that is repeated in the request
 * (`?a=1&a=2`) is evaluated.
 *
 * - `'first-value'`: only the first value is tested, as `URLSearchParams.get`
 *   returns it. Rewrites, redirects and headers use this.
 * - `'every-value'`: a `has` condition matches when any value matches, and a
 *   `missing` condition counts as present only when every value matches. The
 *   middleware matcher uses this because a route handler may read the first,
 *   the last or all values of a repeated key: middleware has to run whenever
 *   any value would require it, and may only be skipped when every value
 *   allows it. Otherwise appending a duplicate, as in
 *   `?resource=public&resource=private`, would skip middleware that guards
 *   `resource=private`.
 *
 * The Next.js router's `matchHas` has the same two modes, except that its
 * single-value mode tests the last value, a pre-existing difference between
 * the two routers.
 */
export type RepeatedValueMode = 'first-value' | 'every-value'

/**
 * Extracts the values a condition is tested against. Only a repeated query
 * key in `'every-value'` mode yields more than one.
 */
function getConditionValues(
  condition: RouteHas,
  url: URL,
  headers: Headers,
  repeatedValues: RepeatedValueMode
): (string | undefined)[] {
  if (condition.type === 'query' && repeatedValues === 'every-value') {
    const values = url.searchParams.getAll(condition.key)
    if (values.length === 0) {
      return [undefined]
    }
    // An empty value counts as absent, as it does for a key that occurs once
    // (`getConditionValue`), so it never matches a condition: `?skip=&skip=1`
    // has `skip` for a `has` condition but not for a `missing` one.
    return values.map((value) => value || undefined)
  }
  return [getConditionValue(condition, url, headers)]
}

/**
 * Normalizes a capture key to only contain a-zA-Z characters
 */
function normalizeCaptureKey(key: string): string {
  return key.replace(/[^a-zA-Z]/g, '')
}

/**
 * Checks if all "has" conditions are satisfied
 */
export function checkHasConditions(
  has: RouteHas[] | undefined,
  url: URL,
  headers: Headers,
  repeatedValues: RepeatedValueMode = 'first-value'
): { matched: boolean; captures: Record<string, string> } {
  if (!has || has.length === 0) {
    return { matched: true, captures: {} }
  }

  const captures: Record<string, string> = {}

  for (const condition of has) {
    let result: ReturnType<typeof matchesCondition> | undefined
    for (const actualValue of getConditionValues(
      condition,
      url,
      headers,
      repeatedValues
    )) {
      const candidate = matchesCondition(actualValue, condition.value)
      if (candidate.matched) {
        result = candidate
        break
      }
    }

    if (!result) {
      return { matched: false, captures: {} }
    }

    if (result.namedCaptures) {
      for (const [key, value] of Object.entries(result.namedCaptures)) {
        captures[key] = value
      }
    }

    // Store captured value with normalized key name for named replacements
    if (result.capturedValue !== undefined && condition.type !== 'host') {
      const normalizedKey = normalizeCaptureKey(condition.key)
      captures[normalizedKey] = result.capturedValue
    }
  }

  return { matched: true, captures }
}

/**
 * Checks if all "missing" conditions are satisfied (i.e., none of them match)
 */
export function checkMissingConditions(
  missing: RouteHas[] | undefined,
  url: URL,
  headers: Headers,
  repeatedValues: RepeatedValueMode = 'first-value'
): boolean {
  if (!missing || missing.length === 0) {
    return true
  }

  for (const condition of missing) {
    // If any missing condition matches (for every value of a repeated query
    // key), the check fails
    const everyValueMatches = getConditionValues(
      condition,
      url,
      headers,
      repeatedValues
    ).every(
      (actualValue) => matchesCondition(actualValue, condition.value).matched
    )

    if (everyValueMatches) {
      return false
    }
  }

  return true
}
