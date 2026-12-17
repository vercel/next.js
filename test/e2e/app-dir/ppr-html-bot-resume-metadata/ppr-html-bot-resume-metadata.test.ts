import { nextTestSetup } from 'e2e-utils'

const PATHNAME = '/html-bot-resume-metadata'
const TITLE = '<title>html-bot-resume-metadata dynamic title</title>'
const MISMATCH_ERROR = 'React will fallback to client rendering'

const USER_AGENTS = {
  browser:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  googlebot:
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  bingbot:
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  'Google-InspectionTool':
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0; +http://www.google.com/bot.html)',
}

function expectNoClientRenderFallback(html: string) {
  expect(html).toContain('dynamic content')
  expect(html).toContain(TITLE)
  // `$RX` is React's instruction to client-render an errored boundary, which
  // is what a resume tree mismatch produces.
  expect(html).not.toContain('$RX(')
}

describe('ppr-html-bot-resume-metadata', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Exercises whatever the serving layer does for each user agent: in deploy
  // mode the platform decides whether to serve the prerendered shell and
  // resume it, or to bypass the shell for bots that need a complete head.
  it.each(Object.entries(USER_AGENTS))(
    'renders dynamic metadata without a client-render fallback for %s',
    async (_name, userAgent) => {
      const res = await next.fetch(PATHNAME, {
        headers: { 'user-agent': userAgent },
      })
      expect(res.status).toBe(200)
      expectNoClientRenderFallback(await res.text())
    }
  )
})

// In minimal mode the platform serves the prerendered shell, which is built
// with streaming metadata, and asks Next.js to resume only its postponed holes.
// Whether an HTML-limited bot is sent the shell is decided by the platform's
// bypass policy, so the resume must render the same metadata tree as the shell
// for every user agent. Otherwise React cannot replay the shell and falls back
// to client rendering. Neither `next start` nor a deployment can force an
// HTML-limited bot onto a dynamic-metadata shell, so this synthesizes the
// platform's resume request directly.
// @force-gate start
describe('ppr-html-bot-resume-metadata minimal mode', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      NEXT_PRIVATE_TEST_HEADERS: '1',
      NEXT_PRIVATE_MINIMAL_MODE: '1',
    },
  })

  it.each(Object.entries(USER_AGENTS))(
    'resumes the dynamic-metadata shell without a tree mismatch for %s',
    async (_name, userAgent) => {
      const { postponed } = JSON.parse(
        await next.readFile(`.next/server/app${PATHNAME}.meta`)
      )
      expect(typeof postponed).toBe('string')

      const outputIndex = next.cliOutput.length
      const res = await next.fetch(PATHNAME, {
        method: 'POST',
        headers: {
          'next-resume': '1',
          'x-matched-path': PATHNAME,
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
