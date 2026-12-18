import { nextTestSetup } from 'e2e-utils'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { retry } from 'next-test-utils'

const appReact = '19.1.10'
const rootReact = '19.2.9'

// Exercise the production CLI against a real npm workspace and assert where
// npm installs each copy of React before Next.js starts.
describe('Pages Router with Next.js hoisted above the app React', () => {
  const { next, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    packageJson: { name: 'pages-workspace-react-root', workspaces: ['apps/*'] },
    dependencies: { react: rootReact, 'react-dom': rootReact },
    installCommand: 'node install.cjs',
    buildCommand: 'node next.cjs build',
    startCommand: 'node next.cjs start',
    buildArgs: [process.env.IS_WEBPACK_TEST ? '--webpack' : '--turbopack'],
    skipStart: true,
  })
  if (skipped) return

  beforeAll(async () => {
    const fromRoot = createRequire(path.join(next.testDir, 'package.json'))
    const fromApp = createRequire(
      path.join(next.testDir, 'apps/foo/package.json')
    )
    const nextPath = fromApp.resolve('next/package.json')
    assert.equal(nextPath, fromRoot.resolve('next/package.json'))
    assert.equal(
      nextPath,
      path.join(next.testDir, 'node_modules/next/package.json')
    )
    const fromNext = createRequire(nextPath)
    for (const pkg of ['react', 'react-dom']) {
      assert.equal(fromApp(`${pkg}/package.json`).version, appReact)
      assert.equal(fromNext(`${pkg}/package.json`).version, rootReact)
      assert.equal(
        fromApp.resolve(`${pkg}/package.json`),
        path.join(next.testDir, 'apps/foo/node_modules', pkg, 'package.json')
      )
    }
    await next.start()
  })

  it('renders static and dynamic pages and keeps the App Router vendored', async () => {
    const $ = await next.render$('/')
    expect($('#react').text()).toBe(appReact)
    expect($('#data-version').text()).toBe(appReact)
    expect($('#counter').attr('disabled')).toBeDefined()
    expect((await next.render$('/ssr'))('#ssr').text()).toBe(
      `SSR with ${appReact}`
    )
    const api = await next.fetch('/api/version')
    expect(api.status).toBe(200)
    expect(await api.json()).toEqual({ react: appReact, reactDom: appReact })
    expect((await next.fetch('/not-a-real-route')).status).toBe(404)
    expect((await next.render$('/app-probe'))('#app-react').text()).toMatch(
      /-canary-/
    )
  })

  it('hydrates and updates a Pages React hook without errors', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      expect(
        await browser.eval('document.querySelector("#counter")?.disabled')
      ).toBe(false)
    })
    await browser.elementByCss('#counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#counter').text()).toBe('1')
    })
    expect(await browser.elementByCss('#react').text()).toBe(appReact)
    expect(await browser.log()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ source: 'error' })])
    )
  })
})
