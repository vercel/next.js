import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry, toggleDevToolsIndicatorPopover } from 'next-test-utils'

export async function waitForPanelRouterTransition() {
  // Run all the necessary CSS transitions
  // and click-outside event handler adjustment due to cascading update.
  // TODO: Consider disabling transitions entirely in Next.js tests.
  await new Promise((resolve) =>
    setTimeout(
      resolve,
      // MENU_DURATION_MS + some flakiness buffer
      200 + 50
    )
  )
}

export async function waitForInstantModeCookie(
  browser: Playwright
): Promise<void> {
  await retry(async () => {
    const cookie = await browser.eval(() => document.cookie)
    expect(cookie).toMatch(/next-instant-navigation-testing=[^;]+/)
  })
}

export async function clearInstantModeCookie(browser: Playwright) {
  await browser.eval(() => {
    document.cookie = 'next-instant-navigation-testing=; path=/; max-age=0'
  })
}

export async function waitForInstantModeCookieAbsent(
  browser: Playwright
): Promise<void> {
  await retry(async () => {
    const cookie = await browser.eval(() => document.cookie)
    expect(cookie).not.toContain('next-instant-navigation-testing=')
  })
}

async function clickInstantNavMenuItem(browser: Playwright) {
  await browser.elementByCss('[data-instant-nav]').click()
}

export async function clickStartCapturing(browser: Playwright) {
  await browser.locator('#instant-nav-pause-toggle').click()
  await waitForInstantModeCookie(browser)
}

export async function clickResume(browser: Playwright) {
  await browser
    .locator('.instant-nav-debugger-paused-button', {
      hasText: 'Resume',
    })
    .click()
}

export async function clickLink(
  browser: Playwright,
  href: string,
  id?: string
) {
  const selector = id ? `#${id}` : `[href="${href}"]`
  await browser.eval((selector) => {
    document.querySelector<HTMLAnchorElement>(selector)!.click()
  }, selector)
}

export function getInstantNavPanel(browser: Playwright) {
  // Wait up to 5s for the panel. elementByCssInstant's 10ms timeout flakes
  // badly under load; waitUntil:false because the page may not fire `load`
  // while the instant lock holds dynamic data, so we must not wait for it.
  return browser.elementByCss('.instant-nav-panel', { waitUntil: false })
}

export async function getInstantNavPanelText(
  browser: Playwright
): Promise<string> {
  return getInstantNavPanel(browser).text()
}

export async function closePanelViaHeader(browser: Playwright) {
  return browser.elementByCss('#_next-devtools-panel-close').click()
}

export async function waitForAppHydration(browser: Playwright) {
  await browser.waitForElementByCss(
    '[data-testid="app-hydration-marker"][data-hydrated="true"]'
  )
}

export async function openInstantNavPanel(browser: Playwright) {
  await toggleDevToolsIndicatorPopover(browser)
  await waitForPanelRouterTransition()
  await clickInstantNavMenuItem(browser)

  await getInstantNavPanel(browser)
  await waitForPanelRouterTransition()
}

export async function isInstantNavPanelMounted(browser: Playwright) {
  return browser.eval(() => {
    const portal = document.querySelector('nextjs-portal')
    const root = portal?.shadowRoot ?? document
    return Boolean(root.querySelector('.instant-nav-panel'))
  })
}

async function clickInstantNavMenuItemIfMounted(browser: Playwright) {
  return browser.eval(() => {
    const portal = document.querySelector('nextjs-portal')
    const root = portal?.shadowRoot ?? document
    const element = root.querySelector<HTMLElement>('[data-instant-nav]')
    if (!element) {
      return false
    }
    element.click()
    return true
  })
}

export async function reopenInstantNavPanelFromMenu(browser: Playwright) {
  await retry(
    async () => {
      if (await isInstantNavPanelMounted(browser)) {
        return
      }
      if (await clickInstantNavMenuItemIfMounted(browser)) {
        return
      }
      await toggleDevToolsIndicatorPopover(browser)
      await waitForPanelRouterTransition()
      if (await isInstantNavPanelMounted(browser)) {
        return
      }
      if (await clickInstantNavMenuItemIfMounted(browser)) {
        return
      }
      throw new Error('Instant nav menu item was not available')
    },
    5_000,
    250
  )
  await getInstantNavPanel(browser)
  await waitForPanelRouterTransition()
}

async function expectInstantNavPanelText(
  browser: Playwright,
  ...expectedText: string[]
) {
  await retry(async () => {
    const text = await getInstantNavPanelText(browser)
    for (const expected of expectedText) {
      expect(text).toContain(expected)
    }
  }, 10_000)
}

export async function expectIdlePanel(browser: Playwright) {
  await expectInstantNavPanelText(
    browser,
    'Pause on navigations',
    'When enabled, every navigation will pause so you can inspect the loading shell before resuming.'
  )
}

export async function expectPendingPanel(browser: Playwright) {
  await expectInstantNavPanelText(
    browser,
    'Waiting for navigation',
    'Click any link or refresh the page to inspect the shell.',
    'Pause on navigations'
  )
}

export async function expectMpaPanel(browser: Playwright) {
  await expectInstantNavPanelText(
    browser,
    'Debugger paused',
    'Resume',
    'Loading shell',
    "You're viewing the shell for this page's initial load.",
    'TARGET'
  )
}

export async function expectSpaPanel(browser: Playwright) {
  await expectInstantNavPanelText(
    browser,
    'Debugger paused',
    'Resume',
    'Loading shell',
    "You're viewing the shell for the current navigation.",
    'SOURCE',
    'TARGET'
  )
}

export async function expectTargetPageMpaShell(browser: Playwright) {
  await browser
    .locator('[data-testid="dynamic-skeleton"]')
    .waitFor({ state: 'visible' })
  await browser
    .locator('[data-testid="param-skeleton"]')
    .waitFor({ state: 'visible' })
  await browser
    .locator('[data-testid="search-param-skeleton"]')
    .waitFor({ state: 'visible' })
  expect(await browser.locator('[data-testid="dynamic-content"]').count()).toBe(
    0
  )
  expect(await browser.locator('[data-testid="param-value"]').count()).toBe(0)
  expect(
    await browser.locator('[data-testid="search-param-value"]').count()
  ).toBe(0)
}

export async function expectTargetPageSpaShell(browser: Playwright) {
  // With App Shell prefetching (the default), a captured SPA navigation shows
  // the same instant shell as an MPA page load: the static skeletons, with
  // runtime params and dynamic data held behind their Suspense boundaries
  // until the lock releases. (They are not baked into the prefetched shell.)
  await browser
    .locator('[data-testid="dynamic-skeleton"]')
    .waitFor({ state: 'visible' })
  await browser
    .locator('[data-testid="param-skeleton"]')
    .waitFor({ state: 'visible' })
  await browser
    .locator('[data-testid="search-param-skeleton"]')
    .waitFor({ state: 'visible' })
  expect(await browser.locator('[data-testid="dynamic-content"]').count()).toBe(
    0
  )
  expect(await browser.locator('[data-testid="param-value"]').count()).toBe(0)
  expect(
    await browser.locator('[data-testid="search-param-value"]').count()
  ).toBe(0)
}

export async function expectTargetPageRendered(browser: Playwright) {
  await browser
    .locator('[data-testid="dynamic-content"]')
    .waitFor({ state: 'visible', timeout: 30000 })
}

export async function expectPostLoadingAt(
  pathname: string,
  browser: Playwright
) {
  await retry(
    async () => {
      expect(new URL(await browser.url()).pathname).toBe(pathname)
    },
    3_000,
    100
  )

  await browser
    .locator('[data-testid="post-loading"]')
    .first()
    .waitFor({ state: 'visible' })
}

export function setupInstantNavPanelTests({ warmTargetPage = false } = {}) {
  const { isNextDev, isTurbopack, next } = nextTestSetup({
    files: __dirname,
  })
  const targetPage = '/target-page/my-post?search=foo'

  if (warmTargetPage && isNextDev && isTurbopack) {
    beforeAll(async () => {
      // Finish the target's first compilation before a browser begins a capture.
      await next.render(targetPage)
    })
  }

  async function openHomeWithTargetPageWarmup() {
    const [browser] = await Promise.all([
      next.browser('/'),
      isNextDev && !isTurbopack
        ? // warmup target page compilation before clicking Start, to avoid extra flakiness.
          next.render(targetPage).catch(() => {})
        : null,
    ])
    await clearInstantModeCookie(browser)
    await browser.waitForElementByCss('[data-testid="home-title"]')
    await waitForAppHydration(browser)
    return browser
  }

  return { next, openHomeWithTargetPageWarmup }
}
