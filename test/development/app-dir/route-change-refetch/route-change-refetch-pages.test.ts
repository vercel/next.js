import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import * as nodeFs from 'node:fs'
import * as nodePath from 'node:path'

describe('route-change-refetch - Pages Router', () => {
  const { next } = nextTestSetup({
    files: nodePath.join(__dirname, 'fixtures/pages'),
  })

  async function addPageAndWaitUntilServable(pathname: string) {
    await next.patchFile(
      `pages${pathname}.tsx`,
      `export default function Page() { return <p id="added">${pathname}</p> }`
    )
    await retry(async () => {
      expect((await next.fetch(pathname)).status).toBe(200)
    }, 15_000)
  }

  async function cleanupAddedPage() {
    if (nodeFs.existsSync(nodePath.join(next.testDir, 'pages/zz-added.tsx'))) {
      await next.deleteFile('pages/zz-added.tsx')
      await retry(async () => {
        expect((await next.fetch('/zz-added')).status).toBe(404)
      }, 15_000)
    }
  }

  it('reloads a tab showing a 404 when that page is added', async () => {
    const browser = await next.browser('/zz-added')
    expect(await browser.elementByCss('body').text()).toContain('404')

    try {
      await addPageAndWaitUntilServable('/zz-added')
      await retry(async () => {
        expect(await browser.elementById('added').text()).toBe('/zz-added')
      }, 15_000)
    } finally {
      await cleanupAddedPage()
    }
  })

  it('reloads a tab showing a page when that page is removed', async () => {
    // The client only reloads when the removed page is the one it's showing,
    // which it decides by comparing the route name in the message against
    // its pathname. This also pins the naming.
    const browser = await next.browser('/existing')
    expect(await browser.elementById('existing').text()).toBe('existing')

    try {
      await next.renameFile('pages/existing.tsx', 'pages/existing.bak')
      await retry(async () => {
        expect(await browser.elementByCss('body').text()).toContain('404')
      }, 15_000)
    } finally {
      if (
        nodeFs.existsSync(nodePath.join(next.testDir, 'pages/existing.bak'))
      ) {
        await next.renameFile('pages/existing.bak', 'pages/existing.tsx')
        await retry(async () => {
          expect((await next.fetch('/existing')).status).toBe(200)
        }, 15_000)
      }
    }
  })

  it('reloads a tab showing a dynamic route when that route is removed', async () => {
    // The client decides whether the removed page is the one it's showing by
    // comparing the route name in the message against its pathname, which
    // for dynamic routes is the pattern ("/posts/[id]"). This pins that the
    // announced name is the pattern too.
    const browser = await next.browser('/posts/123')
    expect(await browser.elementById('dynamic').text()).toBe('dynamic 123')

    try {
      await next.renameFile('pages/posts/[id].tsx', 'pages/posts/id.bak')
      await retry(async () => {
        expect(await browser.elementByCss('body').text()).toContain('404')
      }, 15_000)
    } finally {
      if (
        nodeFs.existsSync(nodePath.join(next.testDir, 'pages/posts/id.bak'))
      ) {
        await next.renameFile('pages/posts/id.bak', 'pages/posts/[id].tsx')
        await retry(async () => {
          expect((await next.fetch('/posts/123')).status).toBe(200)
        }, 15_000)
      }
    }
  })

  it('refetches the route manifest exactly once when a page is added', async () => {
    const manifestRequests: string[] = []
    const browser = await next.browser('/existing', {
      beforePageLoad(page: any) {
        page.on('request', (request: any) => {
          if (request.url().includes('_devPagesManifest')) {
            manifestRequests.push(request.url())
          }
        })
      },
    })
    expect(await browser.elementById('existing').text()).toBe('existing')
    const baseline = manifestRequests.length

    try {
      await addPageAndWaitUntilServable('/zz-added')
      await retry(async () => {
        expect(manifestRequests.length).toBe(baseline + 1)
      }, 15_000)
    } finally {
      await cleanupAddedPage()
    }
  })
})
