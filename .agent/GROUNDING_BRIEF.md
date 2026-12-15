# Architectural Grounding Brief — Native SSR Root `layout.go` (Phase 0, verified in-tree)

All paths/line numbers below were read directly from this checkout on 2026-12-15.

## 1. Existing Go pipeline (`route.go` / `proxy.go`) — the architecture to extend

### Discovery (Rust, Turbopack entrypoints)
- `crates/next-core/src/app_structure.rs:388-389` — `get_directory_tree_internal` accepts
  `route.go` next to `pageExtensions`; line 393 maps stem `layout` into `modules.layout`
  only for page-extension files. **`layout.go` is currently ignored.**
- Same file: route conflict handling at 403-414 (emits `DirectoryTreeIssue` when two
  `route.go`/`route.ts` collide) — the pattern to mirror for `layout.go` vs `layout.tsx`.
- `crates/next-core/src/app_structure.rs:731,2324` — `Entrypoint::AppGoRoute` created for `route.go`;
  `get_entrypoints` (722) returns the entrypoint map consumed by `crates/next-api/src/app.rs:183-193`.

### Discovery (TypeScript)
- `packages/next/src/server/lib/find-page-file.ts:43-45` appends `<path>.go` for `/route`;
  `createValidFileMatcher` at 96-97 `isNativeRoute = /(?:^|[\\/])route\.go$/`;
  `isAppLayoutPage` (161-163) only matches page-extension layouts.
- `test/unit/app-dir/native-route-go-discovery/native-route-go-discovery.test.ts:28-35`
  asserts `/app/layout.go` is **not** an app page today (must stay true for `isAppRouterPage`).
- `packages/next/src/build/analysis/get-page-static-info.ts:653-655,817-821` — `route.go`/`proxy.go`
  require Turbopack (+ `experimental.goRoutes` for proxy). Rust re-validates opt-in:
  `crates/next-api/src/app.rs:1114-1123` (route), `2801-2814` (endpoint output).
- `packages/next/src/lib/go-sdk.ts:148-154` — `scanProject` marks handler dirs
  (`route.go` under appDir, root `proxy.go`) so `go list` can find SDK imports.
  Module mapping constants at 13-16 (`nextjs.org/go`), `ensureGoSdk` at 424.

### Compilation (Rust)
- `crates/next-api/src/app.rs:1167-1171` `GoEndpointKind::{Route,Proxy}`; `analyze_go_package`
  at 2035 (source set, `package main` rejection 2081-2093, handler-presence check 2094-2103);
  `generate_go_package_sources` at 2159 (per-kind handler templates + route id);
  dev single-executable compile at 2849-2985; production all-routes bundle at 2411
  (`go_routes_bundle`, only for `Route` kind — layouts must NOT join it);
  descriptor JSON written at 2996-3002 + executable/nft assets 3017-3064.
- Templates: `crates/next-api/src/templates/go_route_main.go` — worker listens on
  `127.0.0.1:0`, requires env `__NEXT_GO_TOKEN`, prints `\x1eNEXT_GO_READY:<token>:<port>\n`
  to stdout, shuts down on stdin EOF. `go_route_handler.go`/`go_route_dispatch.go` are the
  generated in-package handlers; `go_proxy_handler.go` shows the proxy normalization pattern.
- Turbopack primitives: `turbopack/crates/turbopack-go` (`go_source_set`, `go_declarations`,
  `go_package_bundle_from_sources`, `go_packages_bundle_from_sources`) — used, not modified.

### Runtime invocation (Node)
- `packages/next/src/server/lib/native-route.external.ts` — `NativeRouteManager`:
  `readTarget` (136-175) reads `<distDir>/server/<entry>.native.json` `{executable,goos,goarch,route}`;
  `launch` (196-294) spawns the executable, parses the ready marker, token auth;
  `invoke` (369-392) HTTP-proxies the request with `x-matched-path`;
  `invokeMiddleware` (399-512) is the request/response (non-streaming-proxy) variant.
- Called from `packages/next/src/server/next-server.ts:1135-1169` (route.go) and
  `1850-1876` (proxy.go). Instantiated lazily per server (1151-1157, 1850-1854).
- Switchyard (`packages/next/src/server/lib/switchyard.ts`,
  `packages/next/src/server/switchyard/direct.go`) sends `route.go` requests straight to Go
  workers. **Page requests (and therefore `layout.go`) must go to Node** — Switchyard's route
  table (`switchyard-route-table.ts`) only contains `route.go` routes, so it stays untouched.

### Go SDK today
- `packages/next/go/go.mod` (module `nextjs.org/go`), `packages/next/go/proxy/{proxy,config}.go`,
  `packages/next/go/README.md`. No layout package exists yet.

## 2. App Router rendering pipeline (where the Go boundary lives)

- Loader tree generation (Rust): `crates/next-core/src/app_page_loader_tree.rs:379-493`
  `walk_tree` writes each module as a `[getter, path]` tuple via
  `BaseLoaderTreeBuilder::create_module_tuple_code`
  (`crates/next-core/src/base_loader_tree.rs:109-138`), which processes the file as a JS
  `FileSource`. A `.go` file there would be parsed as JS and fail — it must become a
  synthetic stub module instead.
- Segment config parsing already skips non-JS files:
  `crates/next-core/src/segment_config.rs:480-487`.
- Loader tree consumption: `packages/next/src/server/lib/app-dir-module.ts:31-57`
  `getLayoutOrPageModule` (tuple `[0]` is the async getter, `[1]` the source path string).
- Tree construction: `packages/next/src/server/app-render/create-component-tree.tsx`
  — `parseLoaderTree` (187-201); parallel slots become `LayoutRouter` elements per slot
  (`parallelRouteMap`, 527-727); server layout branch (1043-1119) does
  `createElement(SegmentComponent, {...parallelRouteProps, params}, parallelRouteProps.children)`
  (1067-1077); page branch at 825-929; `rootLayoutAtThisLevel` at 265.
  **This is the integration point**: for a `.go` layout we call the Go worker here and
  convert its JSON tree to elements with `ctx.componentMod.createElement`, substituting
  slot elements — Flight/SSR then serialize normally.
- Flight rendering: `packages/next/src/server/app-render/app-render.tsx:65-73` imports
  `renderToWebFlightStream`/`renderToNodeFlightStream` from the component module;
  `packages/next/src/server/app-render/entry-base.ts:1-11` re-exports them from
  `react-server-dom-webpack/server`. HTML SSR uses React DOM `renderToReadableStream`
  (app-render.tsx ~1905, ~9888) with `getServerInsertedHTML` (e.g. 4173) for
  head-injected scripts/styles (`required-scripts.tsx`, `server-inserted-html.tsx`).
  Because the Go tree becomes ordinary React elements inside this pipeline, metadata
  hoisting, CSS/font preloads (`getLayerAssets`, create-component-tree.tsx:209-216) and
  hydration scripts keep working unchanged — provided the layout renders `<head>`/`<body>`
  (Node conversion synthesizes an empty `<head>` if a root `<html>` lacks one).

## 3. Vendored React Flight wire format (verified, for reference)

- `packages/next/src/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-server.node.production.js:1564`:
  lazy chunk reference is `"$L" + id.toString(16)` (dev build line 2487 identical).
- Host elements serialize as `["$", tag, key, props]`; client references as
  `["$", moduleRef, ...]`; `$` escaping for odd strings. **Decision: Go does not emit raw
  Flight.** Emitting `$L`-style placeholders from Go would duplicate React's serializer and
  break segment-data/prefetch structure (transport nodes in `rsc-transport.ts`). Instead Go
  emits a structured JSON node tree (see `.agent/PROTOCOL_SPEC.md`); Node converts it to
  elements and the real Flight serializer encodes it. This matches how `createComponentTree`
  already builds every other segment.

## 4. Request context available at the boundary

- `AppRenderContext` (`app-render.tsx:406-447`): `ctx.url`, `ctx.query`,
  `ctx.parsedRequestHeaders`, `ctx.workStore`, `ctx.renderOpts.dir`.
- `distDir`: present in `base-server.ts:611` renderOpts, but not yet in the app-render
  `RenderOptsPartial` (`packages/next/src/server/app-render/types.ts:95-259`) nor set in
  `packages/next/src/build/templates/app-page-runtime.ts:1060-1093` — must be added (with
  `join(dir, '.next')` fallback).
- Work unit store (`work-unit-async-storage.external.ts:38-124`): request stores expose
  `url`, `headers`, `cookies`, `mutableCookies` (for Go `Set-Cookie` propagation).
- Redirect/notFound signals: `packages/next/src/client/components/redirect-error.ts:3,8`
  digest format ``NEXT_REDIRECT;<type>;<url>;<status>;``; notFound digest
  `NEXT_HTTP_ERROR_FALLBACK;404` (`packages/next/src/client/components/not-found.ts:21`).
  A server component throwing these digests is the existing control-flow channel
  (child page `notFound()`/`redirect()` from `next/navigation`).

## 5. Endpoint output (how the layout executable gets emitted)

- `crates/next-api/src/app.rs:3206+` `AppEndpoint::output` assembles `server_assets`;
  the Node.js page branch ends ~3885. Piggybacking the Go layout assets onto the
  **Html page endpoint** (only when the loader tree's root `modules.layout` ends `.go`)
  guarantees the descriptor/executable are emitted in dev (on `ensurePage`) and prod
  (before prerender) without new endpoint groups or TS dev-bundler wiring — the same
  mechanism proxy/route descriptors use (`middleware.native.json`, `app<page>.native.json`).
- Fixed descriptor name: `server/go-layout.native.json` (layout is root-only in v1).
