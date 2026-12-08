// Zero-dependency GitHub Actions OIDC -> Vercel OIDC broker exchange script
// used by `.github/workflows/storm-snapshots.yml`.
//
// Security invariants:
// - Strictly validates `broker` as an exact `https://<host>` origin (no path,
//   query, fragment, credentials, localhost, IP literal, or github.com).
// - Hard-rejects `pull_request_target` so fork PRs cannot mint privileged tokens.
// - Skips exchange cleanly on cross-repo fork `pull_request` events.
// - Uses `redirect: 'manual'` on both HTTP calls and masks both JWTs via `::add-mask::`.
// - Never prints raw JWTs to stdout or stderr.
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const LINE_BREAK_RE = /[\r\n]/
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const MAX_BROKER_ATTEMPTS = 4
const MAX_RETRY_DELAY_MS = 15_000
const BASE_RETRY_DELAY_MS = 500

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
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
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
    IPV4_RE.test(host) ||
    host.includes(':') ||
    !host.includes('.')
  ) {
    return null
  }
  return parsed.origin
}

/**
 * @param {string} name
 * @param {string} raw
 * @param {boolean} fallback
 */
function parseBooleanInput(name, raw, fallback) {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: fallback }
  if (trimmed === 'true') return { ok: true, value: true }
  if (trimmed === 'false') return { ok: true, value: false }
  return {
    ok: false,
    message: `Invalid ${name} input ${JSON.stringify(raw)}; expected "true" or "false".`,
  }
}

/**
 * Pure security and routing planner for the GitHub Actions OIDC exchange.
 *
 * @param {{
 *   broker: string
 *   exportEnv: string
 *   required: string
 *   eventName: string
 *   repository: string
 *   prHeadRepoFullName: string
 * }} input
 */
export function resolveOidcExchangePlan(input) {
  const origin = parseBrokerOrigin(input.broker)
  if (origin === null) {
    return {
      ok: false,
      message:
        'broker input must be an exact https://<host> origin (no path, query, fragment, trailing slash, localhost, IP literal, or github.com).',
    }
  }

  const exportEnv = parseBooleanInput('export-env', input.exportEnv, true)
  if (!exportEnv.ok) return exportEnv

  const required = parseBooleanInput('required', input.required, true)
  if (!required.ok) return required

  const eventName = input.eventName.trim()
  if (eventName === 'pull_request_target') {
    return {
      ok: false,
      message:
        'Refusing to exchange OIDC credentials on pull_request_target events because fork pull requests can mint privileged tokens.',
    }
  }

  const repository = input.repository.trim()
  const prHeadRepo = input.prHeadRepoFullName.trim()
  const isForkPr =
    eventName === 'pull_request' &&
    prHeadRepo !== '' &&
    prHeadRepo !== repository

  return {
    ok: true,
    mode: isForkPr ? 'skip-fork-pr' : 'exchange',
    origin,
    exportEnv: exportEnv.value,
    required: required.value,
    isForkPr,
  }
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
 * @param {string | undefined} outputPath
 * @param {(path: string, line: string) => void} writeOutput
 * @param {{ token: string, authenticated: boolean, isForkPr: boolean }} values
 */
function writeActionOutputs(outputPath, writeOutput, values) {
  if (!outputPath) return
  writeOutput(outputPath, `token=${values.token}\n`)
  writeOutput(outputPath, `authenticated=${String(values.authenticated)}\n`)
  writeOutput(outputPath, `is-fork-pr=${String(values.isForkPr)}\n`)
}

/**
 * Performs the hardened GitHub Actions OIDC -> Vercel OIDC broker exchange.
 *
 * @param {{
 *   env?: Readonly<Record<string, string | undefined>>
 *   fetchImpl?: typeof globalThis.fetch
 *   maskSecret?: (value: string) => void
 *   writeOutput?: (path: string, line: string) => void
 *   writeEnv?: (path: string, line: string) => void
 *   sleep?: (ms: number) => Promise<void>
 * }} [options]
 */
export async function exchangeVercelOidcToken(options = {}) {
  const env = options.env ?? process.env
  const fetchImpl = options.fetchImpl ?? fetch
  const maskSecret =
    options.maskSecret ?? ((value) => console.log(`::add-mask::${value}`))
  const writeOutput =
    options.writeOutput ?? ((path, line) => appendFileSync(path, line, 'utf8'))
  const writeEnv =
    options.writeEnv ?? ((path, line) => appendFileSync(path, line, 'utf8'))
  const sleep = options.sleep ?? defaultSleep

  const ghOutput = env.GITHUB_OUTPUT
  const ghEnv = env.GITHUB_ENV

  const plan = resolveOidcExchangePlan({
    broker: env.INPUT_BROKER ?? env.STORM_OIDC_BROKER ?? '',
    exportEnv: env.INPUT_EXPORT_ENV ?? 'true',
    required: env.INPUT_REQUIRED ?? 'true',
    eventName: env.INPUT_EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? '',
    repository: env.INPUT_REPOSITORY ?? env.GITHUB_REPOSITORY ?? '',
    prHeadRepoFullName: env.INPUT_PR_HEAD_REPO_FULL_NAME ?? '',
  })

  if (!plan.ok) {
    return { ok: false, message: plan.message }
  }

  if (plan.mode === 'skip-fork-pr') {
    writeActionOutputs(ghOutput, writeOutput, {
      token: '',
      authenticated: false,
      isForkPr: true,
    })
    return { ok: true, authenticated: false, isForkPr: true, token: '' }
  }

  /**
   * @param {string} message
   */
  function failOrUnauthenticated(message) {
    if (!plan.required) {
      writeActionOutputs(ghOutput, writeOutput, {
        token: '',
        authenticated: false,
        isForkPr: false,
      })
      return { ok: true, authenticated: false, isForkPr: false, token: '' }
    }
    return { ok: false, message }
  }

  const reqUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim() ?? ''
  const reqToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim() ?? ''
  if (!reqUrl || !reqToken) {
    return failOrUnauthenticated(
      'GitHub Actions OIDC environment is unavailable (missing ACTIONS_ID_TOKEN_REQUEST_URL or ACTIONS_ID_TOKEN_REQUEST_TOKEN). Add `permissions: id-token: write` to the workflow or job.'
    )
  }

  let oidcUrl
  try {
    oidcUrl = new URL(reqUrl)
  } catch {
    return failOrUnauthenticated(
      'ACTIONS_ID_TOKEN_REQUEST_URL is not a valid URL.'
    )
  }
  if (oidcUrl.protocol !== 'https:') {
    return failOrUnauthenticated('ACTIONS_ID_TOKEN_REQUEST_URL must use https.')
  }

  oidcUrl.searchParams.set('audience', plan.origin)
  let ghRes
  try {
    ghRes = await fetchImpl(oidcUrl, {
      headers: {
        authorization: `Bearer ${reqToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
    })
  } catch {
    return failOrUnauthenticated(
      'GitHub OIDC token request failed due to a network error.'
    )
  }
  if (!ghRes.ok) {
    return failOrUnauthenticated(
      `GitHub OIDC token request failed (HTTP ${ghRes.status}).`
    )
  }
  const ghJson = await readJsonObject(ghRes)
  const ghJwt = typeof ghJson?.value === 'string' ? ghJson.value : ''
  if (!ghJwt || LINE_BREAK_RE.test(ghJwt)) {
    return failOrUnauthenticated(
      'GitHub OIDC response contained no valid token.'
    )
  }
  maskSecret(ghJwt)

  let brokerRes = null
  let lastErrorMessage = 'Vercel OIDC broker exchange failed.'
  for (let attempt = 1; attempt <= MAX_BROKER_ATTEMPTS; attempt += 1) {
    try {
      brokerRes = await fetchImpl(`${plan.origin}/api/oidc-token`, {
        method: 'POST',
        headers: {
          'x-vercel-trusted-oidc-idp-token': ghJwt,
          authorization: `Bearer ${ghJwt}`,
          accept: 'application/json',
        },
        redirect: 'manual',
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
    const errCode =
      typeof brokerErrJson?.error === 'string' ? brokerErrJson.error : 'unknown'
    lastErrorMessage = `Vercel OIDC broker exchange failed (HTTP ${brokerRes.status}, error=${errCode}).`
    if (isRetryableStatus(brokerRes.status) && attempt < MAX_BROKER_ATTEMPTS) {
      await sleep(retryDelayMs(brokerRes, attempt))
      continue
    }
    break
  }

  if (brokerRes === null || !brokerRes.ok) {
    return failOrUnauthenticated(lastErrorMessage)
  }

  const brokerJson = await readJsonObject(brokerRes)
  const vercelToken =
    typeof brokerJson?.token === 'string' ? brokerJson.token : ''
  if (!vercelToken || LINE_BREAK_RE.test(vercelToken)) {
    return failOrUnauthenticated(
      'Vercel OIDC broker response contained no valid token.'
    )
  }
  maskSecret(vercelToken)

  writeActionOutputs(ghOutput, writeOutput, {
    token: vercelToken,
    authenticated: true,
    isForkPr: false,
  })
  if (plan.exportEnv && ghEnv) {
    writeEnv(ghEnv, `VERCEL_OIDC_TOKEN=${vercelToken}\n`)
  }

  return { ok: true, authenticated: true, isForkPr: false, token: vercelToken }
}

async function main() {
  const result = await exchangeVercelOidcToken()
  if (!result.ok) {
    console.error(`::error::${result.message}`)
    process.exit(1)
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
if (isEntrypoint) {
  main().catch((error) => {
    console.error(
      `::error::${error instanceof Error ? error.message : String(error)}`
    )
    process.exit(1)
  })
}
