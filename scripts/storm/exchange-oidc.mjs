#!/usr/bin/env node
// Zero-dependency GitHub Actions OIDC -> Vercel OIDC broker exchange script
// used by `.github/actions/setup-storm/action.yml`.
//
// Security invariants:
// - Strictly validates `STORM_OIDC_BROKER` as an exact `https://<host>` origin
//   (no port, path, query, fragment, credentials, trailing dot, localhost,
//   IP literal, single-label host, or github.com).
// - Fails closed on `pull_request` and `pull_request_target` events so fork PRs
//   cannot mint privileged tokens.
// - Uses `redirect: 'manual'` and `AbortSignal.timeout(...)` on both HTTP calls.
// - Masks both JWTs via `::add-mask::`, writes only `token=<jwt>` to
//   `GITHUB_OUTPUT`, and never prints raw JWTs to stdout or stderr.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const LINE_BREAK_RE = /[\r\n]/
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const DISALLOWED_EVENTS = new Set(['pull_request', 'pull_request_target'])
const MAX_BROKER_ATTEMPTS = 4
const MAX_RETRY_DELAY_MS = 15_000
const BASE_RETRY_DELAY_MS = 500
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

/**
 * @param {string} rawOrigin
 * @returns {string | null}
 */
export function parseBrokerOrigin(rawOrigin) {
  const trimmed = rawOrigin.trim()
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.port !== '' ||
    trimmed !== parsed.origin
  ) {
    return null
  }
  const host = parsed.hostname.toLowerCase()
  if (
    host === 'github.com' ||
    host.endsWith('.github.com') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.') ||
    IPV4_RE.test(host) ||
    host.includes(':') ||
    !host.includes('.')
  ) {
    return null
  }
  return parsed.origin
}

/**
 * @param {Response} response
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function readJsonObject(response) {
  try {
    const parsed = JSON.parse(await response.text())
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null
    }
    return Object.fromEntries(Object.entries(parsed))
  } catch {
    return null
  }
}

/**
 * @param {number} status
 */
function isRetryableStatus(status) {
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  )
}

/**
 * @param {Response | null} response
 * @param {number} attempt
 */
function retryDelayMs(response, attempt) {
  const retryAfter = response?.headers.get('retry-after')?.trim()
  if (retryAfter !== undefined && /^\d+$/.test(retryAfter)) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS)
    }
  }
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS)
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Performs the hardened GitHub Actions OIDC -> Vercel OIDC broker exchange.
 *
 * @param {{
 *   env?: Readonly<Record<string, string | undefined>>
 *   fetchImpl?: typeof globalThis.fetch
 *   maskSecret?: (value: string) => void
 *   writeOutput?: (path: string, line: string) => void
 *   sleep?: (ms: number) => Promise<void>
 *   requestTimeoutMs?: number
 * }} [options]
 */
export async function exchangeVercelOidcToken(options = {}) {
  const env = options.env ?? process.env
  const fetchImpl = options.fetchImpl ?? fetch
  const maskSecret =
    options.maskSecret ?? ((value) => console.log(`::add-mask::${value}`))
  const writeOutput =
    options.writeOutput ??
    ((path, line) => fs.appendFileSync(path, line, 'utf8'))
  const sleep = options.sleep ?? defaultSleep
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  const origin = parseBrokerOrigin(env.STORM_OIDC_BROKER ?? '')
  if (origin === null) {
    return {
      ok: false,
      message:
        'STORM_OIDC_BROKER must be an exact https://<host> origin (no port, path, query, fragment, trailing slash/dot, localhost, IP literal, or github.com).',
    }
  }

  const eventName = env.GITHUB_EVENT_NAME?.trim() ?? ''
  if (DISALLOWED_EVENTS.has(eventName)) {
    return {
      ok: false,
      message: `Refusing to exchange OIDC credentials on ${eventName} events; this script is restricted to trusted non-PR workflows.`,
    }
  }

  const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim() ?? ''
  const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim() ?? ''
  if (!reqUrl || !reqToken) {
    return {
      ok: false,
      message:
        'GitHub Actions OIDC environment is unavailable (missing ACTIONS_ID_TOKEN_REQUEST_URL or ACTIONS_ID_TOKEN_REQUEST_TOKEN). Add `permissions: id-token: write` to the workflow or job.',
    }
  }

  let oidcUrl
  try {
    oidcUrl = new URL(reqUrl)
  } catch {
    return {
      ok: false,
      message: 'ACTIONS_ID_TOKEN_REQUEST_URL is not a valid URL.',
    }
  }
  if (oidcUrl.protocol !== 'https:') {
    return {
      ok: false,
      message: 'ACTIONS_ID_TOKEN_REQUEST_URL must use https.',
    }
  }

  oidcUrl.searchParams.set('audience', origin)
  let ghRes
  try {
    ghRes = await fetchImpl(oidcUrl, {
      headers: {
        authorization: `Bearer ${reqToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
  } catch {
    return {
      ok: false,
      message: 'GitHub OIDC token request failed due to a network error.',
    }
  }
  if (!ghRes.ok) {
    return {
      ok: false,
      message: `GitHub OIDC token request failed (HTTP ${ghRes.status}).`,
    }
  }
  const ghJson = await readJsonObject(ghRes)
  const ghJwt = typeof ghJson?.value === 'string' ? ghJson.value : ''
  if (!ghJwt || LINE_BREAK_RE.test(ghJwt)) {
    return {
      ok: false,
      message: 'GitHub OIDC response contained no valid token.',
    }
  }
  maskSecret(ghJwt)

  let brokerRes = null
  let lastErrorMessage = 'Vercel OIDC broker exchange failed.'
  for (let attempt = 1; attempt <= MAX_BROKER_ATTEMPTS; attempt += 1) {
    try {
      brokerRes = await fetchImpl(`${origin}/api/oidc-token`, {
        method: 'POST',
        headers: {
          'x-vercel-trusted-oidc-idp-token': ghJwt,
          authorization: `Bearer ${ghJwt}`,
          accept: 'application/json',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch {
      brokerRes = null
      lastErrorMessage = `Vercel OIDC broker request failed due to a network error (attempt ${attempt}/${MAX_BROKER_ATTEMPTS}).`
      if (attempt < MAX_BROKER_ATTEMPTS) {
        await sleep(retryDelayMs(null, attempt))
        continue
      }
      break
    }

    if (brokerRes.ok) {
      break
    }

    const brokerErrJson = await readJsonObject(brokerRes)
    const rawErrCode =
      typeof brokerErrJson?.error === 'string'
        ? brokerErrJson.error.replace(/[\r\n]+/g, ' ').trim()
        : ''
    const errCode = rawErrCode || 'unknown'
    lastErrorMessage = `Vercel OIDC broker exchange failed (HTTP ${brokerRes.status}, error=${errCode}).`
    if (isRetryableStatus(brokerRes.status) && attempt < MAX_BROKER_ATTEMPTS) {
      await sleep(retryDelayMs(brokerRes, attempt))
      continue
    }
    break
  }

  if (brokerRes === null || !brokerRes.ok) {
    return { ok: false, message: lastErrorMessage }
  }

  const brokerJson = await readJsonObject(brokerRes)
  const vercelToken =
    typeof brokerJson?.token === 'string' ? brokerJson.token : ''
  if (!vercelToken || LINE_BREAK_RE.test(vercelToken)) {
    return {
      ok: false,
      message: 'Vercel OIDC broker response contained no valid token.',
    }
  }
  maskSecret(vercelToken)

  if (env.GITHUB_OUTPUT) {
    writeOutput(env.GITHUB_OUTPUT, `token=${vercelToken}\n`)
  }

  return { ok: true, token: vercelToken }
}

async function main() {
  const result = await exchangeVercelOidcToken()
  if (!result.ok) {
    console.error(`::error::${result.message}`)
    process.exit(1)
  }
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return (
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(
      `::error::${error instanceof Error ? error.message : String(error)}`
    )
    process.exit(1)
  })
}
