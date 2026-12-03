# @next/playwright

> - **Status:** Experimental. This API is not yet stable.
> - **Requires:** [Cache Components](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheComponents) to be enabled.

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

## Inspecting layout shifts

After a page load or client navigation has settled, read the layout shifts recorded by the browser in the current document:

```ts
import { readLayoutShifts } from '@next/playwright'

await page.goto('/products')
await expect(page.getByRole('heading', { name: 'Products' })).toBeVisible()
const result = await readLayoutShifts(page)
console.log(result)
```

Wait for the particular content under test (for example, the products that replace a loading placeholder). The result contains each shift's time, score, recent-input flag and the rectangles of elements that moved. A moved element can be pushed by a sibling; the report does not identify the component responsible. The maximum session score excludes recent input, but the entries retain it so you can inspect a control that jumped after a click.

If the movement occurs when streamed content replaces a loading state, see [Choosing a fallback](https://nextjs.org/docs/app/guides/streaming#choosing-a-fallback) for how to reserve space for the resolved content. Check the same interaction again after the change.

Read the result before a full navigation replaces the document. On a client navigation the buffer also includes earlier entries in that document; use the timestamps to relate entries to your interaction. A browser that lacks layout-shift entries returns `supported: false`. This is a diagnostic for the observed document, not a field Core Web Vitals measurement.
