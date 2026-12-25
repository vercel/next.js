# Next.js Framework Bug: `not-found` / `forbidden` / `unauthorized` `cacheLife` and `cacheTag` Leak Into Sibling Static Routes

**Verified against:** `vercel/next.js` `canary` commit `020f36fc` (2026-12-25)

**Observed on:** `notionnext-org/NotionNext` (`Next.js 16.5.3` with `cacheComponents: true`) during Pages Router → App Router migration re-testing; related hybrid Pages `i18n` 404 interception observed on `ajnart/homarr`.

---

## Summary

Under `cacheComponents: true`, calling `'use cache'` with `cacheLife(...)` (or `cacheTag(...)`) inside `not-found.tsx` (as well as `forbidden.tsx` or `unauthorized.tsx` when `experimental.authInterrupts` is enabled) silently mutates the `PrerenderStore` of **every sibling static route** under the same layout segment—even routes that return HTTP `200` and never call `notFound()`.

For a root `app/not-found.tsx`, this leaks into **every static route in the entire application**:

- **`Cache-Control` / ISR downgrade:** Putting `cacheLife({ revalidate: 60, expire: 31536000 })` in `app/not-found.tsx` or `app/[lang]/not-found.tsx` silently downgrades completely static sibling routes (zero `'use cache'` calls, zero `cacheLife` calls, or `cacheLife({ revalidate: Infinity, expire: Infinity })`) from `Cache-Control: s-maxage=31536000` (`revalidate: false`) to `Cache-Control: s-maxage=60, stale-while-revalidate=31535940`.
- **Cache tag contamination (`cacheTag`):** Any `cacheTag(...)` called inside `not-found.tsx` is merged into `revalidateStore.tags` for every sibling route under that layout, so calling `revalidateTag(...)` for 404-page data invalidates every sibling static route's cache entry too.
- **Client Router Cache `stale` time downgrade:** Lower `stale` values from `not-found.tsx` shrink `x-nextjs-stale-time` on every sibling route.
- **Same mechanism affects `forbidden.tsx` and `unauthorized.tsx`:** All three HTTP access fallback conventions flow through the same unconditional `createBoundaryConventionElement` → `<LayoutRouter>` prop serialization path.

---

## Root Cause

### 1. `createComponentTreeInternal` eagerly instantiates `not-found`, `forbidden`, and `unauthorized` on every sibling route render

In `packages/next/src/server/app-render/create-component-tree.tsx`, whenever a layout segment defines `not-found`, `forbidden`, or `unauthorized`, Next.js resolves those Server Components (`lines 196-204, 275-305`), wraps them in JSX elements via `createBoundaryConventionElement` (`lines 503-526, 1241-1290`), and passes them as props on `<LayoutRouter>` for the `children` slot (`lines 538-548, 700-724`):

```tsx
// packages/next/src/server/app-render/create-component-tree.tsx:503-526 (canary 020f36fc)
  const [notFoundElement, notFoundFilePath] =
    await createBoundaryConventionElement({
      ctx,
      conventionName: 'not-found',
      Component: NotFound,
      styles: notFoundStyles,
      tree,
    })

  const [forbiddenElement] = await createBoundaryConventionElement({
    ctx,
    conventionName: 'forbidden',
    Component: Forbidden,
    styles: forbiddenStyles,
    tree,
  })

  const [unauthorizedElement] = await createBoundaryConventionElement({
    ctx,
    conventionName: 'unauthorized',
    Component: Unauthorized,
    styles: unauthorizedStyles,
    tree,
  })
```

```tsx
// packages/next/src/server/app-render/create-component-tree.tsx:700-724 (canary 020f36fc)
          createElement(LayoutRouter, {
            parallelRouterKey: parallelRouteKey,
            error: ErrorComponent,
            errorStyles: wrappedErrorStyles,
            errorScripts: errorScripts,
            template: /* ... */,
            templateStyles: templateStyles,
            templateScripts: templateScripts,
            notFound: notFoundComponent,
            forbidden: forbiddenComponent,
            unauthorized: unauthorizedComponent,
            ...(isSegmentViewEnabled && {
              segmentViewBoundaries,
            }),
          }),
```

```tsx
// packages/next/src/server/app-render/create-component-tree.tsx:1268-1270 (canary 020f36fc)
  const element = Component
    ? createElement(Fragment, null, createElement(Component, null), styles)
    : undefined
```

`<LayoutRouter>` is a Client Component (`packages/next/src/client/components/layout-router.tsx:749-753`) that forwards these props into `<HTTPAccessFallbackBoundary>` (`packages/next/src/client/components/http-access-fallback/error-boundary.tsx:113-120`), which only displays them if an HTTP access fallback error is caught at runtime.

However, because `<LayoutRouter>` is a Client Component boundary, React Flight **must eagerly execute and serialize all Server Component props** (`notFound`, `forbidden`, `unauthorized`) during the RSC prerender of **every sibling route** under that layout—even when the sibling route succeeds with HTTP `200` and never triggers `notFound()`.

### 2. `'use cache'` inside the eagerly rendered fallback propagates `cacheLife` and `cacheTag` into the sibling route's `PrerenderStore`

During a static prerender (`packages/next/src/server/app-render/app-render.tsx:9835-9857`), Next.js runs the entire segment tree inside a single `finalServerPrerenderStore` initialized to `INFINITE_CACHE`:

```ts
// packages/next/src/server/app-render/app-render.tsx:9835-9850 (canary 020f36fc)
      const finalServerPrerenderStore: PrerenderStore = (prerenderStore = {
        type: 'prerender',
        phase: 'render',
        rootParams,
        fallbackRouteParams,
        implicitTags,
        renderSignal: finalServerRenderController.signal,
        controller: finalServerReactController,
        stagedRendering: finalStageController,
        cacheSignal: null,
        dynamicTracking: serverDynamicTracking,
        revalidate: INFINITE_CACHE,
        expire: INFINITE_CACHE,
        stale: INFINITE_CACHE,
        tags: [...implicitTags.tags],
```

When React Flight renders `<NotFound />` to serialize `<LayoutRouter notFound={...} />`, any `'use cache'` call inside `not-found.tsx` records its `cacheLife(...)` (`packages/next/src/server/use-cache/cache-life.ts:95-121`) and `cacheTag(...)` (`packages/next/src/server/use-cache/cache-tag.ts:35-41`), creates a `PublicCacheContext` with `skipPropagation: false` (`packages/next/src/server/use-cache/use-cache-wrapper.ts:2299-2317`), and propagates its cache metadata straight into `finalServerPrerenderStore`:

```ts
// packages/next/src/server/use-cache/use-cache-wrapper.ts:1029-1052 (canary 020f36fc)
function propagateCacheLifeAndTagsToRevalidateStore(
  revalidateStore: RevalidateStore,
  metadata: CacheResultMetadata
): void {
  const outerTags = (revalidateStore.tags ??= [])

  for (const tag of metadata.tags) {
    if (!outerTags.includes(tag)) {
      outerTags.push(tag)
    }
  }

  if (revalidateStore.stale > metadata.stale) {
    revalidateStore.stale = metadata.stale
  }

  if (revalidateStore.revalidate > metadata.revalidate) {
    revalidateStore.revalidate = metadata.revalidate
  }

  if (revalidateStore.expire > metadata.expire) {
    revalidateStore.expire = metadata.expire
  }
}
```

```ts
// packages/next/src/server/use-cache/use-cache-wrapper.ts:1116-1123 (canary 020f36fc)
      case 'prerender':
      case 'prerender-runtime':
      case 'prerender-legacy':
        propagateCacheLifeAndTagsToRevalidateStore(
          cacheContext.outerWorkUnitStore,
          metadata
        )
        break
```

Finally, `app-render.tsx` (`lines 3489-3525, 10261-10264, 10315-10318`) copies `finalServerPrerenderStore`'s mutated `revalidate`, `expire`, `stale`, and `tags` directly onto the sibling route's render metadata, and `getCacheControlHeader` (`packages/next/src/server/lib/cache-control.ts:17-35`) emits `s-maxage=60, stale-while-revalidate=31535940` instead of `s-maxage=31536000`.

---

## Real-World & Minimal Reproduction

### Real-World Case (`notionnext-org/NotionNext`)

In `NotionNext` migrated to App Router with `cacheComponents: true`:

- `app/[lang]/orders/lookup/page.js` and `app/[lang]/auth/result/page.js` are purely static routes (no `'use cache'`, no `cacheLife`), and `app/[lang]/playbook/[slug]/page.js` explicitly sets `cacheLife({ revalidate: Infinity, expire: Infinity })`.
- `app/[lang]/not-found.js` (and subsequently root `app/not-found.js`) rendered `Layout404` using `getNotFoundPageData()`, which initially called `'use cache'` + `cacheLife({ revalidate: 60, expire: 31536000 })` (matching the site's Notion CMS revalidate interval).
- **Observed result:** All three static sibling routes (`/zh-CN/orders/lookup`, `/en/orders/lookup`, `/zh-CN/auth/result`, `/zh-CN/playbook/[slug]`) were emitted with `initialRevalidateSeconds: 60` and served `Cache-Control: s-maxage=60, stale-while-revalidate=31535940` instead of `s-maxage=31536000`.
- **Verification of cause:** Changing ONLY `getNotFoundPageData()` in `lib/appPageData.js` from `cacheLife({ revalidate: 60, expire: 31536000 })` to `cacheLife({ revalidate: Infinity, expire: Infinity })` immediately restored `initialRevalidateSeconds: false` and `Cache-Control: s-maxage=31536000` on all three sibling static routes.

### Minimal Reproduction

1. Create a Next.js app with `cacheComponents: true` in `next.config.ts`.
2. Add `app/layout.tsx`:
   ```tsx
   export default function RootLayout({ children }: { children: React.ReactNode }) {
     return (
       <html lang="en">
         <body>{children}</body>
       </html>
     )
   }
   ```
3. Add `app/not-found.tsx` (or `app/[lang]/not-found.tsx`) using `'use cache'` with a finite `cacheLife` and `cacheTag`:
   ```tsx
   import { cacheLife, cacheTag } from 'next/cache'

   async function getNotFoundSuggestions() {
     'use cache'
     cacheLife({ revalidate: 60, expire: 31536000 })
     cacheTag('not-found-suggestions')
     return ['Home', 'Docs']
   }

   export default async function NotFound() {
     const links = await getNotFoundSuggestions()
     return <main>Not Found ({links.join(', ')})</main>
   }
   ```
4. Add a completely static sibling route `app/about/page.tsx`:
   ```tsx
   export default function AboutPage() {
     return <main>Static About Page</main>
   }
   ```
5. Run `next build && next start` and inspect `.next/prerender-manifest.json` and `curl -I http://127.0.0.1:3000/about`:
   - **Actual:** `.next/prerender-manifest.json` sets `"initialRevalidateSeconds": 60` on `/about`, `x-next-cache-tags` includes `not-found-suggestions`, and `GET /about` returns `Cache-Control: s-maxage=60, stale-while-revalidate=31535940`.
   - **Expected:** `/about` never invoked `notFound()`, so it should retain `"initialRevalidateSeconds": false`, `Cache-Control: s-maxage=31536000`, and must not inherit `not-found-suggestions`.

---

## Proposed Fix

Two complementary levels of fix, depending on desired architecture:

1. **Immediate isolation of fallback cache metadata during normal sibling renders:**
   When rendering `not-found`, `forbidden`, and `unauthorized` boundary fallback elements inside `createBoundaryConventionElement` (`packages/next/src/server/app-render/create-component-tree.tsx:503-526, 1241-1290`) for a non-error route render, wrap the fallback subtree in an isolated `workUnitAsyncStorage` boundary (or pass a `skipPropagation: true` / isolated `RevalidateStore` scope for un-triggered HTTP access fallback props) so `propagateCacheLifeAndTagsToRevalidateStore` does not mutate the enclosing sibling route's `revalidate`, `expire`, `stale`, or `tags` unless the fallback is actually the active rendered error response (e.g., `/_not-found` or a route that triggered `notFound()`).
2. **Longer-term architectural fix (avoid eager fallback rendering on healthy routes):**
   Do not eagerly render and embed `not-found.tsx` / `forbidden.tsx` / `unauthorized.tsx` Server Component payloads as props on every sibling route's `<LayoutRouter>` when the route has not triggered an HTTP access fallback; fetch or render the boundary fallback only when an HTTP access fallback is actually triggered.

---

## Related 404 Interception Note (Hybrid Pages `i18n` + App Router)

Observed separately on `ajnart/homarr` (`Next.js 16.5.3` with 32-locale Pages `i18n` retained alongside 5 migrated App Router routes):

- In `packages/next/src/server/base-server.ts:3359-3387` (`canary 020f36fc`), `renderErrorToResponseImpl()` unconditionally resolves `UNDERSCORE_NOT_FOUND_ROUTE_ENTRY` (`/_not-found`) from `app/` whenever `this.enabledDirectories.app` is `true`, before checking `await this.hasPage('/404')`:

```ts
// packages/next/src/server/base-server.ts:3359-3387 (canary 020f36fc)
      if (is404) {
        if (hasAppDir) {
          // Use the not-found entry in app directory
          result = await this.findPageComponents({
            locale: getRequestMeta(ctx.req, 'locale'),
            page: UNDERSCORE_NOT_FOUND_ROUTE_ENTRY,
            query,
            params: {},
            isAppPath: true,
            shouldEnsure: true,
            url: ctx.req.url,
          })
          using404Page = result !== null
        }

        if (!result && (await this.hasPage('/404'))) {
          result = await this.findPageComponents({
            locale: getRequestMeta(ctx.req, 'locale'),
            page: '/404',
            query,
            params: {},
            isAppPath: false,
            shouldEnsure: true,
            url: ctx.req.url,
          })
          using404Page = result !== null
        }
      }
```

- Because App Router's `/_not-found` does not participate in Pages Router `i18n` locale routing, introducing any `app/` route (and root `app/not-found.tsx` or default `/_not-found`) causes 404 responses triggered by **retained Pages Router `i18n` routes** (e.g. `getServerSideProps` returning `{ notFound: true }` on `/ar/b/nonexistent`, `/lv/onboard`, `/ro/user/preferences`) to bypass `pages/404.tsx` and render App Router's single unlocalized `/_not-found`, dropping per-locale `<html lang="...">` attributes across all non-default locales (96 probes on `homarr`).
- For incremental migrations of Pages `i18n` apps, `renderErrorToResponseImpl()` should either honor `pages/404` when a Pages Router route returned `{ notFound: true }` (or when `nextConfig.i18n` is active and `pages/404` exists and no localized App not-found matches), or document the override explicitly as a migration blocker.
