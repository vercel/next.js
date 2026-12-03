# @next/playwright

> - **Status:** Experimental. This API is not yet stable.
> - **Requires:** [Cache Components](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheComponents) for `instant()`.

Playwright helpers for testing Next.js applications.

See the [Playwright guide](https://nextjs.org/docs/app/guides/testing/playwright#testing-instant-navigations)
for installation, parameters, initial page loads, and navigation caveats.

## Instant Navigation Testing

An **instant navigation** commits immediately without waiting for data fetching.
The cached shell — including any Suspense loading boundaries — renders right
away, and dynamic data streams in afterward. The shell is the instant part, not
the full page.

`instant()` lets you test whether a route achieves this. While the callback is
active, navigations render only cached and prefetched content. Dynamic data is
deferred until the callback returns. This lets you make deterministic assertions
against the shell without race conditions.

The tool assumes a warm cache: all prefetches have completed and all cacheable
data is available. This way you're testing whether the route is _structured
correctly_ for instant navigation, independent of network timing. If content you
expected to be cached is missing inside the callback, it points to a problem — a
missing `use cache` directive, a misplaced Suspense boundary, or a similar gap.
For [same-page search-parameter updates](https://nextjs.org/docs/app/guides/testing/playwright#search-parameter-updates),
waiting for fresh data can be intentional.

### Examples

**Loading shell appears instantly** (dynamic content behind a Suspense boundary):

```ts
import { expect, test } from '@playwright/test'
import { instant } from '@next/playwright'

test('shows loading shell during navigation', async ({ page }) => {
  await page.goto('/')

  await instant(page, async () => {
    await page.click('a[href="/dashboard"]')
    await page.waitForURL((url) => url.pathname === '/dashboard')

    // The loading shell is visible — dynamic data is deferred
    await expect(page.locator('[data-testid="loading"]')).toBeVisible()
  })

  // After instant() returns, dynamic data streams in normally
  await expect(page.locator('[data-testid="content"]')).toBeVisible()
})
```

**Fully instant navigation** (all content is cached):

```ts
import { expect, test } from '@playwright/test'
import { instant } from '@next/playwright'

test('navigates to profile instantly', async ({ page }) => {
  await page.goto('/')

  await instant(page, async () => {
    await page.click('a[href="/profile"]')
    await page.waitForURL((url) => url.pathname === '/profile')

    // All content renders immediately
    await expect(page.locator('[data-testid="profile-name"]')).toBeVisible()
    await expect(page.locator('[data-testid="profile-bio"]')).toBeVisible()
  })
})
```

### Enabling in production builds

In development (`next dev`), the testing API is available by default. In
production builds, it is disabled unless you explicitly opt in during both
`next build` and `next start`:

```js
// next.config.js
module.exports = {
  cacheComponents: true,
  experimental: {
    exposeTestingApiInProductionBuild: true,
  },
}
```

This is not meant to be deployed to live production sites. Only enable it in
controlled testing environments like preview deployments or CI.

## How it works

`instant()` sets a cookie that tells Next.js to serve only cached data during
navigations. While the cookie is active:

- **Client-side navigations**: The router renders only what is available in the
  prefetch cache. Dynamic data is deferred until the cookie is cleared.
- **Server renders (initial load, reload, MPA navigation)**: The server responds
  with only the static shell, without any per-request dynamic data.

When the callback completes, the cookie is cleared and normal behavior resumes.

## Design

The layering between this package and Next.js is intentionally very thin. This
serves as a reference implementation that other testing frameworks and dev tools
can replicate with minimal effort. The entire mechanism is a single cookie:

```ts
// Set the cookie to enter instant mode
document.cookie = 'next-instant-navigation-testing=1; path=/'

// ... run assertions ...

// Clear the cookie to resume normal behavior
document.cookie = 'next-instant-navigation-testing=; path=/; max-age=0'
```

See the [helper implementation](https://github.com/vercel/next.js/blob/canary/packages/next-playwright/src/index.ts)
for browser-context cookie handling and cleanup when assertions fail.

## Reading layout shifts

`readLayoutShifts(page)` returns the browser's buffered layout shifts for the current document. It does not require Cache Components.

```ts
import { readLayoutShifts } from '@next/playwright'

const { supported, entries, maxSessionScore } = await readLayoutShifts(page)
```

`entries` describes the elements that moved. `maxSessionScore` excludes shifts following recent input. When the browser does not support layout shift entries, the result is `{ supported: false, entries: [], maxSessionScore: null }`.

See [Measuring layout shifts](https://nextjs.org/docs/app/guides/testing/playwright#measuring-layout-shifts) for a complete test and [Choosing a fallback](https://nextjs.org/docs/app/guides/streaming#choosing-a-fallback) for guidance on streamed content.
