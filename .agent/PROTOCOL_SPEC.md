# Protocol Spec — `layout.go` IPC (frozen contract for Agents 1–5)

## Go SDK API (`nextjs.org/go/layout`, in `packages/next/go/layout/`)

User writes `app/layout.go` (root layout only in v1), package must not be `main`:

```go
package layout

import (
    "nextjs.org/go/layout"
)

func Layout(ctx *layout.Context, props layout.Props) layout.Node {
    return layout.Html(layout.Attrs{layout.A("lang", "en")},
        layout.Head(layout.Attrs{}),
        layout.Body(layout.Attrs{}, layout.Div(layout.Attrs{layout.A("class", "shell")}, props.Children)),
    )
}
```

- `type LayoutFunc func(ctx *Context, props Props) Node`
- `Props{ Children Node; Slots map[string]Node; Params map[string][]string; SearchParams url.Values }`
  - `Params` mirrors `route.go` `ParamValues` semantics (catch-all = many values);
    helper `Param(props, name) string` joins with `/` via first value semantics of route.go
    (`r.PathValue` equivalent): single value as-is, catch-all joined with `/`.
  - `Children` is `Slot("children")`; `Slots[name]` is `Slot(name)` for parallel routes.
- `Context{ Request *http.Request }` with helpers:
  `Header(name string) string`, `Cookie(name string) (*http.Cookie, error)` (delegate to Request),
  `SetCookie(c *http.Cookie)` (collected, returned to Node),
  `Redirect(url string)` — panics with the SDK sentinel (status 307),
  `NotFound()` — panics with the SDK sentinel.
- Node builders (all return `Node`, children flattened, `nil` children dropped):
  `El(tag string, attrs Attrs, children ...Node)`, typed helpers
  `Html/Head/Body/Div/Span/P/Main/Header/Footer/Nav/Section/Article/H1..H6/Script/Link/Meta/Title/Textarea/Style` with signature `(attrs Attrs, children ...Node)`,
  `Text(s string)` (also accept plain `string` children via `Text` only — Go has no implicit conv;
  `El` children are `Node`; provide `Text`), `Fragment(children ...Node)`,
  `Children() Node`, `Slot(name string) Node`.
- `type Attr struct{ Name, Value string; Bool bool }`, `type Attrs []Attr`,
  helpers `A(name, value string) Attr`, `BoolA(name string) Attr`.
- `func Handler(fn LayoutFunc) http.Handler` — decodes the IPC request (below), builds
  `http.Request` (method, URL, headers, context), recovers Redirect/NotFound panics,
  marshals the response. Imported by the Rust-generated handler, never by user code directly.

## IPC transport (existing Go worker mechanics)

- Descriptor: `<distDir>/server/go-layout.native.json`
  = `{"executable":"go-layout-<hash>","goos":...,"goarch":...,"kind":"layout","source":"app/layout.go"}`.
- Worker binary: generated `main` (template `go_layout_main.go`) identical in lifecycle to
  `go_route_main.go` (token env `__NEXT_GO_TOKEN`, readiness line `\x1eNEXT_GO_READY:<token>:<port>`,
  TCP `127.0.0.1:0`, shutdown on stdin EOF). Auth header `x-next-internal-go-token` per request.
- Request: `POST /` with JSON body:
  ```json
  {"v":1,"method":"GET","url":"/users/123?x=1",
   "headers":{"cookie":["a=1"],"x-test":["v"]},
   "params":{"id":["123"]},
   "searchParams":{"x":["1"]},
   "slots":["children","modal"]}
  ```
- Response JSON (`Content-Type: application/json`), one of:
  - `200 {"node": <Node>}` — success.
  - `200 {"redirect":{"url":"/login","status":307}}` — from `layout.Redirect`.
  - `200 {"notFound":true}` — from `layout.NotFound`.
  - Any of the above may include `"setCookies":[{"name","value","path","domain","maxAge","expires" (unix seconds),"httpOnly","secure","sameSite"}]`.
    Same-name cookies with different paths/domains are rejected (`500 {"error":…}`).
  - `500 {"error":"..."}` — panic/other error (Node surfaces as a render error).
- **Deferred streaming:** if the tree contains `layout.Defer` nodes, the
  response is `application/x-ndjson` instead, one JSON frame per line:
  1. `{"node":<Node with {"t":"deferred","id":N} placeholders>,"deferred":true,"setCookies":[…]}`
  2. one frame per deferred node as it completes:
     `{"id":N,"node":<Node>}`, `{"id":N,"redirect":{…}}`,
     `{"id":N,"notFound":true}`, or `{"id":N,"error":"…"}` (nested
     deferred nodes are an error frame).
  3. `{"done":true,"setCookies":[…]}`.
  IDs are request-owned (a shared `Defer` node is cloned per request, never
  mutated). Trees without deferred nodes keep the single-JSON contract.

## Node tree JSON (`<Node>`)

```json
{"t":"element","tag":"div","attrs":[["class","shell"],["hidden",true]],"children":[<Node>...]}
{"t":"text","text":"hello"}
{"t":"fragment","children":[<Node>...]}
{"t":"slot","name":"children"}
{"t":"deferred","id":1}
```
Attr values: string, or `true` for boolean attributes. `false`/empty-string attrs are dropped by the SDK.

## Node side

- Manager: `packages/next/src/server/lib/native-layout.external.ts` —
  `renderGoLayout(opts)` singleton per `distDir`; reads the descriptor, spawns/retires workers
  on executable change (dev re-reads every render; prod caches per executable path),
  POSTs the request above, returns the parsed response. Modeled on
  `native-route.external.ts` (`NativeRouteManager.launch` readiness parsing).
- Boundary: `create-component-tree.tsx` layout branch, when the loader-tree layout tuple
  path ends `.go`: convert JSON → elements via `ctx.componentMod.createElement`,
  substituting `Slot(name)` with `parallelRouteProps[name]`; throw digest errors for
  redirect (`NEXT_REDIRECT;replace;<url>;<status>;`) / notFound (`NEXT_HTTP_ERROR_FALLBACK;404`);
  apply `setCookies` to the request store's `mutableCookies` when present;
  synthesize `<head></head>` as first child of a root `<html>` that lacks one.
- Rust: `GoEndpointKind::Layout`; generated handler template calls
  `layout.Handler(Layout)`; validation requires `func Layout` in `layout.go`;
  assets piggybacked on the Html page endpoint (see Grounding Brief §5).
- Unsupported in v1 (document): Edge runtime, Webpack, nested (non-root)
  `layout.go` (warned and ignored), adapter deployments,
  `output: "export"` (already rejected for goRoutes in `config.ts`).
  Cache Components works: the stub's `force-dynamic` segment config keeps
  Go segments out of the static prerender (verified with
  `__NEXT_CACHE_COMPONENTS=true` in dev and start modes).

## `page.go` (extension, SSR only)

Same IPC and descriptor mechanics, per page: `func Page(ctx *page.Context, props page.Props) page.Node`
in `nextjs.org/go/page` (delegates to the layout handler, slots dropped).
Descriptor per page at `server/app<route>[.<slot>].native.json`
(`kind: "page"`, plus a `route` selection key), emitted by the page's Html
endpoint; the route is `normalizeAppPath(pagePath)` with intercept markers
(`(.)`, `(..)`, `(...)`) stripped from segments. For non-children slots the
descriptor suffix is `.s<FNV-1a64(selectionKey)>`, not the literal slot name
(`foo.modal` route segment vs `@modal` slot on `/foo` would collide):
e.g. `/go/@modal/page.go` → `server/app/go.s<hash>.native.json`, and an
intercepted `@modal/(.)photo/[id]/page.go` renders at route `/photo/[id]`
in slot `modal` → `server/app/photo/[id].s<hash>.native.json`.
The selection key (bundle dispatch + `x-next-go-page` header) is
`encodeURIComponent(route)#encodeURIComponent(slot)` — ASCII-safe and
unambiguous. Params are sent decoded (TSX parity); search params come from
the parsed query. Pages always render dynamically. Production builds bundle
all pages into one `go-pages-<hash>` executable.

## Fixture (Agent 5)

`test/e2e/app-dir/native-layout-go/` — `app/layout.go` (SDK shell, echoes cookie/header into
a `data-*`/text node), `app/page.tsx` (`export const dynamic = 'force-dynamic'`, server
component + `'use client'` counter with `useState`), `go.mod`, `next.config.ts`
(`experimental.goRoutes: true`). Assertions: dev+start serve Go shell + page markup,
hydration with zero mismatch console errors, counter increments on click,
header/cookie echo, redirect route, notFound route.
