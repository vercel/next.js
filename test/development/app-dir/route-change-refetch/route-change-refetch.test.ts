import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'
import type { Page } from 'playwright'
import * as nodeFs from 'node:fs'
import * as nodePath from 'node:path'

// The client decides whether an announcement is about the page it's showing by
// comparing the announced name against its pathname, so the name has to be the
// route ("/zz-added"), not the entrypoint ("/zz-added/page").
function recordRouteAnnouncements(announcements: string[]) {
  return (page: Page) => {
    page.on('websocket', (ws) => {
      if (!ws.url().includes('/_next/hmr')) {
        return
      }
      ws.on('framereceived', (frame) => {
        const payload =
          typeof frame.payload === 'string'
            ? frame.payload
            : frame.payload.toString('utf8')
        let message: { type?: string; data?: unknown[] }
        try {
          message = JSON.parse(payload)
        } catch {
          return
        }
        if (message.type === 'addedPage' || message.type === 'removedPage') {
          announcements.push(`${message.type} ${message.data?.[0]}`)
        }
      })
    })
  }
}

describe('route-change-refetch - App Router', () => {
  const { next } = nextTestSetup({
    files: nodePath.join(__dirname, 'fixtures/app'),
  })

  async function addPageAndWaitUntilServable(pathname: string) {
    await next.patchFile(
      `app${pathname}/page.tsx`,
      `export default function Page() { return <p id="added">${pathname}</p> }`
    )
    await retry(async () => {
      expect((await next.fetch(pathname)).status).toBe(200)
    }, 15_000)
  }

  // Wait for the removal to land. A change that's still propagating when the
  // test ends gets announced during the next test, which makes that test's tab
  // refetch when it never asked for it.
  async function cleanupAddedPage() {
    if (nodeFs.existsSync(nodePath.join(next.testDir, 'app/zz-added'))) {
      await next.deleteFile('app/zz-added/page.tsx')
      await retry(async () => {
        expect((await next.fetch('/zz-added')).status).toBe(404)
      }, 15_000)
    }
  }

  it('announces an added page under its route name, and announces nothing else', async () => {
    const announcements: string[] = []
    const browser = await next.browser('/existing', {
      beforePageLoad: recordRouteAnnouncements(announcements),
    })
    expect(await browser.elementById('existing').text()).toBe('existing')

    try {
      await addPageAndWaitUntilServable('/zz-added')
      await retry(async () => {
        expect(announcements).toEqual(['addedPage /zz-added'])
      }, 15_000)
      // Announcing a route that didn't change makes every tab showing it
      // refetch for nothing.
      await waitFor(1000)
      expect(announcements).toEqual(['addedPage /zz-added'])
    } finally {
      await cleanupAddedPage()
    }
  })

  it('updates a tab showing a 404 when that page is added', async () => {
    // Regression test: a route that sorts after all existing ones used to
    // not be announced.
    const browser = await next.browser('/zz-added')
    expect(await browser.elementByCss('body').text()).toContain(
      'This page could not be found'
    )

    try {
      await addPageAndWaitUntilServable('/zz-added')
      // If the tab reacts to the announcement before the server can serve
      // the page, it gets the 404 again and stays there — a pre-existing
      // bug that's being fixed separately. Editing the page makes the
      // server announce again, now that the page can be served.
      // TODO: Remove these edits (in the tests below too) once that bug is
      // fixed; these tests then cover it directly.
      await next.patchFile(
        'app/zz-added/page.tsx',
        `export default function Page() { return <p id="added" data-rev="2">/zz-added</p> }`
      )
      await retry(async () => {
        expect(await browser.elementById('added').text()).toBe('/zz-added')
      }, 15_000)
    } finally {
      await cleanupAddedPage()
    }
  })

  it('updates a tab showing a page when that page is removed', async () => {
    const announcements: string[] = []
    const browser = await next.browser('/existing', {
      beforePageLoad: recordRouteAnnouncements(announcements),
    })
    expect(await browser.elementById('existing').text()).toBe('existing')

    try {
      await next.renameFile('app/existing/page.tsx', 'app/existing/page.bak')
      await retry(async () => {
        expect(await browser.elementByCss('body').text()).toContain(
          'This page could not be found'
        )
      }, 15_000)
      expect(announcements).toEqual(['removedPage /existing'])
    } finally {
      if (
        nodeFs.existsSync(nodePath.join(next.testDir, 'app/existing/page.bak'))
      ) {
        await next.renameFile('app/existing/page.bak', 'app/existing/page.tsx')
        await retry(async () => {
          expect((await next.fetch('/existing')).status).toBe(200)
        }, 15_000)
      }
    }
  })

  it('updates a tab showing a page that is renamed', async () => {
    // A rename keeps the number of routes the same, so a diff that only
    // compares how many there are sees no change at all.
    const announcements: string[] = []
    const browser = await next.browser('/renamed-a', {
      beforePageLoad: recordRouteAnnouncements(announcements),
    })
    expect(await browser.elementById('renamed').text()).toBe('renamed')

    try {
      await next.renameFile('app/renamed-a', 'app/renamed-b')
      await retry(async () => {
        expect(await browser.elementByCss('body').text()).toContain(
          'This page could not be found'
        )
      }, 15_000)
      await retry(async () => {
        expect([...announcements].sort()).toEqual([
          'addedPage /renamed-b',
          'removedPage /renamed-a',
        ])
      }, 15_000)
    } finally {
      if (nodeFs.existsSync(nodePath.join(next.testDir, 'app/renamed-b'))) {
        await next.renameFile('app/renamed-b', 'app/renamed-a')
        await retry(async () => {
          expect((await next.fetch('/renamed-a')).status).toBe(200)
        }, 15_000)
      }
    }
  })

  it('updates a tab showing a 404 when a dynamic route that matches is added', async () => {
    const browser = await next.browser('/docs/abc')
    expect(await browser.elementByCss('body').text()).toContain(
      'This page could not be found'
    )

    try {
      await next.patchFile(
        'app/docs/[slug]/page.tsx',
        `export default async function Page(props: {
          params: Promise<{ slug: string }>
        }) {
          const { slug } = await props.params
          return <p id="added">{slug}</p>
        }`
      )
      await retry(async () => {
        expect((await next.fetch('/docs/abc')).status).toBe(200)
      }, 15_000)
      await next.patchFile(
        'app/docs/[slug]/page.tsx',
        `export default async function Page(props: {
          params: Promise<{ slug: string }>
        }) {
          const { slug } = await props.params
          return <p id="added" data-rev="2">{slug}</p>
        }`
      )
      await retry(async () => {
        expect(await browser.elementById('added').text()).toBe('abc')
      }, 15_000)
    } finally {
      if (nodeFs.existsSync(nodePath.join(next.testDir, 'app/docs'))) {
        await next.deleteFile('app/docs/[slug]/page.tsx')
        await retry(async () => {
          expect((await next.fetch('/docs/abc')).status).toBe(404)
        }, 15_000)
      }
    }
  })

  it('updates a tab showing a 404 when a page in a route group is added', async () => {
    const browser = await next.browser('/grouped')
    expect(await browser.elementByCss('body').text()).toContain(
      'This page could not be found'
    )

    try {
      await next.patchFile(
        'app/(group)/grouped/page.tsx',
        `export default function Page() { return <p id="added">grouped</p> }`
      )
      await retry(async () => {
        expect((await next.fetch('/grouped')).status).toBe(200)
      }, 15_000)
      await next.patchFile(
        'app/(group)/grouped/page.tsx',
        `export default function Page() { return <p id="added" data-rev="2">grouped</p> }`
      )
      await retry(async () => {
        expect(await browser.elementById('added').text()).toBe('grouped')
      }, 15_000)
    } finally {
      if (nodeFs.existsSync(nodePath.join(next.testDir, 'app/(group)'))) {
        await next.deleteFile('app/(group)/grouped/page.tsx')
        await retry(async () => {
          expect((await next.fetch('/grouped')).status).toBe(404)
        }, 15_000)
      }
    }
  })

  it('switches a tab between a dynamic route and a more specific page', async () => {
    const browser = await next.browser('/posts/123')
    expect(await browser.elementById('dynamic').text()).toBe('dynamic 123')

    try {
      // Adding a static page that takes precedence for the URL the tab is
      // showing must switch the tab to it.
      await next.patchFile(
        'app/posts/123/page.tsx',
        `export default function Page() { return <p id="static">static 123</p> }`
      )
      await retry(async () => {
        expect(await (await next.fetch('/posts/123')).text()).toContain(
          'id="static"'
        )
      }, 15_000)
      await next.patchFile(
        'app/posts/123/page.tsx',
        `export default function Page() { return <p id="static" data-rev="2">static 123</p> }`
      )
      await retry(async () => {
        expect(await browser.elementById('static').text()).toBe('static 123')
      }, 15_000)

      // Removing it must switch the tab back to the dynamic route.
      await next.deleteFile('app/posts/123/page.tsx')
      await retry(async () => {
        expect(await browser.elementById('dynamic').text()).toBe('dynamic 123')
      }, 15_000)
    } finally {
      if (nodeFs.existsSync(nodePath.join(next.testDir, 'app/posts/123'))) {
        await next.deleteFile('app/posts/123/page.tsx')
        await retry(async () => {
          const html = await (await next.fetch('/posts/123')).text()
          expect(html).toContain('id="dynamic"')
          expect(html).not.toContain('id="static"')
        }, 15_000)
      }
    }
  })
})
