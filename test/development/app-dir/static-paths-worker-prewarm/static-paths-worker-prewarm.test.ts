import fs from 'node:fs/promises'
import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// The dev server starts the static paths worker while a dynamic route is being
// compiled, so the first request to each route below exercises that cold path.
// Every test requests its route for the first time, so they must not share
// routes.
describe('static-paths-worker-prewarm', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('renders a generated param on the first request', async () => {
    const $ = await next.render$('/1')
    expect($('#slide').text()).toBe('Slide 1')

    const $2 = await next.render$('/83')
    expect($2('#slide').text()).toBe('Slide 83')
  })

  // `dynamicParams` is not supported with Cache Components, and its build error
  // would break the other routes, so the page is only added for this test.
  // @force-gate !cacheComponents
  it('returns 404 for an unknown param with dynamicParams = false on the first request', async () => {
    await next.patchFile(
      'app/strict/[id]/page.tsx',
      await fs.readFile(
        path.join(__dirname, 'fixtures/strict-page.tsx'),
        'utf8'
      )
    )
    // Wait until the new directory is picked up, using a static sibling so the
    // dynamic route itself is not requested (and compiled) before the
    // assertion. Otherwise a 404 could also mean "route not discovered yet".
    await next.patchFile(
      'app/strict/ready/page.tsx',
      'export default function Page() { return <p id="ready">ready</p> }'
    )
    await retry(async () => {
      const $ready = await next.render$('/strict/ready')
      expect($ready('#ready').text()).toBe('ready')
    })

    const res = await next.fetch('/strict/zzz')
    expect(res.status).toBe(404)

    const $ = await next.render$('/strict/a')
    expect($('#strict').text()).toBe('Strict a')
  })

  it('surfaces an error thrown by generateStaticParams', async () => {
    const outputIndex = next.cliOutput.length
    const res = await next.fetch('/throws/x')
    expect(res.status).toBe(500)

    await retry(async () => {
      expect(next.cliOutput.slice(outputIndex)).toContain(
        'static-paths-worker-prewarm: generateStaticParams failed'
      )
    })
  })

  it('renders a dynamic route without generateStaticParams', async () => {
    const $ = await next.render$('/plain/x')
    expect($('#plain').text()).toBe('Plain x')
  })
})
