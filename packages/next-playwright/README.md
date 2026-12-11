# @next/playwright

> - **Status:** Experimental. This API is not yet stable.

Playwright helpers for testing Next.js applications:

- [`instant()`](#instant-navigation-testing) asserts on what a navigation
  shows before dynamic data streams in.
- [`suspenseLayoutShifts()`](#suspense-layout-shifts) returns the Suspense
  boundaries whose content moved the page when it replaced its fallback.

See the [Playwright guide](https://nextjs.org/docs/app/guides/testing/playwright#testing-instant-navigations)
for installation, parameters, initial page loads, and navigation caveats.

## Instant Navigation Testing

> **Requires:** [Cache Components](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheComponents) to be enabled.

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

## Suspense layout shifts

`suspenseLayoutShifts()` loads a page and returns each streamed Suspense
boundary whose content had a different height than its fallback and moved what
follows it. It reports what the
[`experimental.suspenseLayoutShiftWarning`](https://nextjs.org/docs/app/api-reference/config/next-config-js/suspenseLayoutShiftWarning)
warning logs, as data, and does not need that option or Cache Components. It
works in `next dev` and against a production build.

```ts
import { expect, test } from '@playwright/test'
import { suspenseLayoutShifts } from '@next/playwright'

test('the dashboard loads without moving', async ({ page }) => {
  const shifts = await suspenseLayoutShifts(page, async () => {
    await page.goto('/dashboard')
  })

  expect(shifts.map((shift) => shift.message)).toEqual([])
})
```

Each shift has the warning's `message`, the `fallback` and `content` elements,
their heights, the fallback's markup (`fallbackHTML`), and the element that
moved with its distance. In `next dev` it also has the component that renders
the boundary and its file and line. See
[Finding Suspense layout shifts](https://nextjs.org/docs/app/guides/testing/playwright#finding-suspense-layout-shifts)
for the fields, parameters and limitations.

### How it works

The helper adds an init script to the page that runs the detector behind the
warning, read from the `next` package installed in the project, so the two stay
in step with the React version that Next.js ships. The detector watches the
comment markers React writes around a streaming boundary and measures the
fallback and the content. Its reports are sent to the test through a function
exposed on the page.
