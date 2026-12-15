# Native Go root layout verification

Verifies native SSR root `layout.go` support: `app/layout.go` (package
`layout`, using the `nextjs.org/go/layout` SDK) renders the `<html>` shell
and echoes the `x-go-layout` request header and the `go_layout_cookie`
cookie into `data-go-layout` markup around a TypeScript page. The page is a
force-dynamic server component rendering a `'use client'` counter.

Run (requires a Go toolchain; Turbopack only):

```bash
pnpm test-dev-turbo test/e2e/app-dir/native-layout-go/native-layout-go.test.ts
pnpm test-start-turbo test/e2e/app-dir/native-layout-go/native-layout-go.test.ts
```

The committed `go.mod` intentionally has no `nextjs.org/go` require/replace:
`next dev`/`next build` adds it via `ensureGoSdk`, mirroring
`native-route-go`.

Coverage:

- Dev and start serve the Go shell around the TS page, with header/cookie
  echo.
- Hydration produces no mismatch console errors, and the client counter
  increments on click.
- `?go=redirect` triggers `ctx.Redirect("/redirect-target")` (307).
- `?go=notfound` triggers `ctx.NotFound()` (404).

Gated with
`@force-gate turbopack && (!vercel || adapter) && !cacheComponents && !deploy`:
Cache Components static-shell/PPR rendering and adapter deployments are
unsupported for `layout.go` in v1.
