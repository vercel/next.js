import { readFileSync } from 'fs'

export type CheckCookie = {
  name: string
  value: string
  httpOnly: boolean
  /** Absent for a cookie given inline, which is for the dev server. */
  domain?: string
  path?: string
  secure?: boolean
}

export const COOKIE_USAGE =
  'Pass a cookie as --cookie "name=value", or a file of cookies as --cookie ./auth.json (Playwright storageState or a Netscape cookie jar).'

/** Whether a `--cookie` argument is the path of a file. */
export const isCookieFile = (arg: string) => !arg.includes('=')

/**
 * The cookies of every `--cookie` argument. Throws a message that repeats
 * neither the argument nor what a file holds: it can be a session.
 */
export function readCookies(args: string[] = []): CheckCookie[] {
  return args.flatMap((arg) => {
    if (isCookieFile(arg)) return readCookieFile(arg)
    const split = arg.indexOf('=')
    const value = arg.slice(split + 1)
    if (value.trim() === '<value>') {
      throw new Error(
        'Replace <value> in --cookie with the value of the cookie, or pass a file of cookies: --cookie ./auth.json'
      )
    }
    return { name: arg.slice(0, split).trim(), value, httpOnly: false }
  })
}

function readCookieFile(file: string): CheckCookie[] {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new Error(COOKIE_USAGE)
  }
  const now = Date.now() / 1000
  const found: (CheckCookie & { expires: number })[] = []
  const invalid = new Error(
    'The --cookie file is neither Playwright storageState JSON nor a Netscape cookie jar.'
  )
  if (/^\s*[{[]/.test(text)) {
    let cookies: unknown
    try {
      cookies = JSON.parse(text)?.cookies
    } catch {
      throw invalid
    }
    if (!Array.isArray(cookies)) throw invalid
    for (const cookie of cookies) {
      if (typeof cookie?.name !== 'string' || typeof cookie.value !== 'string')
        throw invalid
      found.push({
        name: cookie.name,
        value: cookie.value,
        httpOnly: cookie.httpOnly === true,
        secure: cookie.secure === true,
        domain: typeof cookie.domain === 'string' ? cookie.domain : undefined,
        path: typeof cookie.path === 'string' ? cookie.path : undefined,
        // Playwright writes -1 for a session cookie.
        expires: typeof cookie.expires === 'number' ? cookie.expires : 0,
      })
    }
  } else {
    for (const line of text.split(/\r?\n/)) {
      const httpOnly = line.startsWith('#HttpOnly_')
      const row = httpOnly ? line.slice('#HttpOnly_'.length) : line
      if (!row.trim() || row.startsWith('#')) continue
      const fields = row.split('\t')
      if (fields.length !== 7) throw invalid
      const [domain, , path, secure, expires, name, value] = fields
      found.push({
        name,
        value,
        httpOnly,
        domain,
        path,
        secure: secure === 'TRUE',
        expires: Number(expires) || 0,
      })
    }
  }
  return found
    .filter(({ expires }) => expires <= 0 || expires > now)
    .map(({ expires: _, ...cookie }) => cookie)
}

const isLoopback = (host: string) =>
  host === 'localhost' || host === '127.0.0.1' || host === '[::1]'

/**
 * The cookies meant for the dev server's host. A file can hold those of other
 * sites, which are not sent. A session can be saved for 127.0.0.1 while the
 * dev server is opened as localhost, or the other way around.
 */
export function cookiesFor(cookies: CheckCookie[], hostname: string) {
  return cookies.filter(({ domain }) => {
    if (domain === undefined) return true
    const host = domain.replace(/^\./, '').toLowerCase()
    return (
      hostname === host ||
      hostname.endsWith('.' + host) ||
      (isLoopback(host) && isLoopback(hostname))
    )
  })
}

/** The `cookie` header for a request to `pathname`. */
export function cookieHeader(
  cookies: CheckCookie[],
  pathname = '/'
): { cookie?: string } {
  const sent = cookies.filter(({ path = '/' }) => {
    const prefix = path.endsWith('/') ? path : path + '/'
    return pathname === path || pathname.startsWith(prefix)
  })
  return sent.length > 0
    ? { cookie: sent.map(({ name, value }) => `${name}=${value}`).join('; ') }
    : {}
}
