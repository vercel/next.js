import fs from 'node:fs/promises'
import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import { createNowRouteMatches, retry } from 'next-test-utils'

const MARKET = 'de'
const PATHNAME = `/${MARKET}`
const MATCHED_PATH = '/[market]'
const MISMATCH_ERROR = 'React will fallback to client rendering'

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

// The user agents that hit the resume mismatch in production, plus Googlebot
// and a browser, which must keep working. Link-preview fetchers send a
// browser-shaped UA, which is easy to misclassify as human traffic.
const USER_AGENTS = {
  browser: BROWSER_UA,
  googlebot:
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'link preview':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
  facebookexternalhit:
    'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  bingbot:
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  'AdsBot-Google-Mobile':
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 (compatible; AdsBot-Google-Mobile; +http://www.google.com/mobile/adsbot.html)',
}

// A resume response only contains the shell's postponed holes: the session
// boundary and the metadata.
function expectNoClientRenderFallback(html: string, market = MARKET) {
  expect(html).toContain('session: anonymous')
  expect(html).toContain(
    `<title>ppr-root-param-html-bot-resume ${market}</title>`
  )
  // `$RX` is React's instruction to client-render an errored boundary, which
  // is what a resume tree mismatch produces.
  expect(html).not.toContain('$RX(')
}

const DIAGNOSTIC_HEADERS = [
  'x-vercel-cache',
  'x-vercel-id',
  'age',
  'cache-control',
  'x-next-prelude-metadata',
  'x-nextjs-postponed',
  'x-nextjs-prerender',
]

// Shows which cache state (MISS, HIT, STALE, BYPASS, PRERENDER) served each
// response, so a deploy failure tells whether the platform resumed a shell it
// just generated, a cached shell without the metadata marker, or one with it.
function describeResponse(
  res: { status: number; headers: { get(name: string): string | null } },
  html: string
) {
  const titleIndex = html.indexOf('<title>')
  const headEndIndex = html.indexOf('</head>')
  return {
    status: res.status,
    ...Object.fromEntries(
      DIAGNOSTIC_HEADERS.map((name) => [name, res.headers.get(name)])
    ),
    titleInHead:
      titleIndex !== -1 && headEndIndex !== -1 && titleIndex < headEndIndex,
    clientRenderFallback: html.includes('$RX('),
  }
}

describe('ppr-root-param-html-bot-resume', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // The market's shell is generated on its first request. In deploy mode, the
  // platform caches it and serves it to later requests, resuming its postponed
  // state, unless its bypass policy sends the user agent to a full render.
  // `/` reaches the same route through a proxy rewrite.
  const cases = [PATHNAME, '/'].flatMap((pathname) =>
    Object.entries(USER_AGENTS).map(
      ([name, userAgent]) => [pathname, name, userAgent] as const
    )
  )
  it.each(cases)(
    'renders %s without a client-render fallback for %s',
    async (pathname, name, userAgent) => {
      const warmup = await next.fetch(pathname, {
        headers: { 'user-agent': BROWSER_UA },
      })
      expect(warmup.status).toBe(200)

      const res = await next.fetch(pathname, {
        headers: { 'user-agent': userAgent },
      })
      const html = await res.text()
      console.log(
        `[browser-warmed-shell] ${JSON.stringify({
          userAgent: name,
          pathname,
          ...describeResponse(res, html),
        })}`
      )
      expect(res.status).toBe(200)
      expect(html).toContain(`market ${MARKET}`)
      expectNoClientRenderFallback(html)
    }
  )

  // A proxy that puts request properties into the market segment can give
  // crawlers market values that browsers never request, so those shells are
  // generated and served under bot traffic only. Each user agent gets its own
  // never-requested market and requests it repeatedly, without a warm-up.
  it.each(Object.entries(USER_AGENTS))(
    'renders a market only requested by %s without a client-render fallback',
    async (name, userAgent) => {
      const market = `only-${name.replace(/\W+/g, '-').toLowerCase()}`
      // Make every attempt before asserting, so a failure still records how
      // the platform served the later attempts.
      const attempts: Array<{ status: number; html: string }> = []
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await next.fetch(`/${market}`, {
          headers: { 'user-agent': userAgent },
        })
        const html = await res.text()
        console.log(
          `[bot-only-shell] ${JSON.stringify({
            userAgent: name,
            market,
            attempt,
            ...describeResponse(res, html),
          })}`
        )
        attempts.push({ status: res.status, html })
      }

      for (const { status, html } of attempts) {
        expect(status).toBe(200)
        expect(html).toContain(`market ${market}`)
        expectNoClientRenderFallback(html, market)
      }
    }
  )
})

// Locally, only the platform's resume request reaches the shell for these bots:
// `next start` itself bypasses the shell for HTML-limited bots. This generates
// the market's shell with a regular `next start`, restarts the same build in
// minimal mode, and resumes the generated shell's postponed state the way the
// platform does, for each user agent.
// @force-gate start
describe('ppr-root-param-html-bot-resume minimal mode', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  let postponed: string

  beforeAll(async () => {
    const res = await next.fetch(PATHNAME, {
      headers: { 'user-agent': BROWSER_UA },
    })
    if (res.status !== 200) {
      throw new Error(`Expected ${PATHNAME} to render, got ${res.status}`)
    }

    // The generated shell is written to the route cache in the background.
    const routeCacheDir = path.join(next.testDir, '.next/server/route-cache')
    const metaPath = await retry(async () => {
      const files = await fs.readdir(routeCacheDir, { recursive: true })
      const found = files
        .map((file) => path.join(routeCacheDir, file))
        .find(
          (file) =>
            path.basename(file) === `${MARKET}.meta` &&
            path.basename(path.dirname(file)) === '$'
        )
      if (!found) {
        throw new Error(`No generated shell for ${PATHNAME} in the route cache`)
      }
      return found
    })
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'))
    if (typeof meta.postponed !== 'string') {
      throw new Error(`Expected the ${PATHNAME} shell to have postponed state`)
    }
    postponed = meta.postponed

    await next.stop()
    await next.start({
      skipBuild: true,
      env: {
        NEXT_PRIVATE_TEST_HEADERS: '1',
        NEXT_PRIVATE_MINIMAL_MODE: '1',
      },
    })
  })

  it.each(Object.entries(USER_AGENTS))(
    'resumes the generated market shell without a tree mismatch for %s',
    async (_name, userAgent) => {
      const outputIndex = next.cliOutput.length
      const res = await next.fetch(PATHNAME, {
        method: 'POST',
        headers: {
          'next-resume': '1',
          'x-matched-path': MATCHED_PATH,
          'x-now-route-matches': createNowRouteMatches({
            market: MARKET,
          }).toString(),
          'user-agent': userAgent,
        },
        body: postponed,
      })
      expect(res.status).toBe(200)
      expectNoClientRenderFallback(await res.text())
      expect(next.cliOutput.slice(outputIndex)).not.toContain(MISMATCH_ERROR)
    }
  )
})
