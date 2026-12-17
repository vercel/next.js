# Next.js Go SDK

The `nextjs.org/go` module is the Go SDK for Next.js Go handlers, enabled with
`experimental.goRoutes: true`. It ships inside the installed `next` package.

## Proxy helpers

Import `nextjs.org/go/proxy` to continue or rewrite requests in `proxy.go`:

```go
package proxy

import (
    "net/http"
    "nextjs.org/go/proxy"
)

func Proxy(w http.ResponseWriter, r *http.Request) {
    if r.URL.Path == "/old-path" {
        proxy.Rewrite(w, "/new-path")
        return
    }
    proxy.Next(w)
}
```

Use `proxy.WithRequestHeaders(headers)` with either helper to replace downstream
request headers. No option, or `proxy.WithRequestHeaders(nil)`, keeps them unchanged;
`proxy.WithRequestHeaders(http.Header{})` removes them all. Options apply in order,
so the last `WithRequestHeaders` wins.

`nextjs.org/go` is the module path, not an importable root package. Import its subpackages;
a plain `route.go` needs only the standard library.

## Module mapping

The SDK is the `nextjs.org/go` module shipped inside the installed `next` package.
Code that imports one of its packages must be in a Go module. Once it does,
`next dev` and `next build` add a requirement and a directory replacement to its
real location in `go.mod`. They log when they change `go.mod`, the same way they
reconfigure `tsconfig.json`:

```go
require nextjs.org/go v0.0.0

replace nextjs.org/go => ./node_modules/next/go
```

Editors, linters and other Go tools resolve the SDK through this ordinary
replacement, always at the installed Next.js version, without downloads or
`go.sum` entries.

- **Requirement:** added when a handler's selected source files, a Go package,
  its tests, or a dependency imports a `nextjs.org/go/*` package. Handler directories
  include build-tagged and platform-suffixed siblings so SDK requirements are
  available across targets. Actual routes under `testdata` or `vendor` are
  included without treating unused Go fixture modules as application code.
  Removing unused requirements is left to `go mod tidy`. If it removes one used only
  by a route that Go's wildcard patterns skip, Next.js adds it back when needed.
  During `next dev`, a changed handler result triggers setup; a `go.mod` update
  then makes Turbopack compile it again.
- **Replacement:** kept pointing at the installed SDK while the module requires
  it. With pnpm it names the package's real directory under `node_modules/.pnpm`,
  so it changes when `next` or one of its peer dependencies is upgraded, and the
  next `next dev` or `next build` updates it. Modules that neither require nor
  import the SDK are left unchanged.
- **Monorepos:** the `go.mod` can be in the application, in a directory nested in
  it, or at the workspace root, and `next` can be installed anywhere inside
  Turbopack's root (`turbopack.root`), such as the workspace's `node_modules`.
  Directory replacements can target ancestor modules within that root.
- **Libraries:** a Go package that imports `nextjs.org/go/proxy` requires `nextjs.org/go v0.0.0` in
  its own `go.mod`. The application's replacement applies to it too, so nothing
  needs to be published. Its own replacement, for developing it on its own, is
  ignored by applications.
- **No module:** Go cannot resolve `nextjs.org/go` outside a module, so `next dev` and
  `next build` warn about Go files that import it without a `go.mod`.
- **Go version:** the SDK declares `go 1.21`, so modules with a `go 1.21` line or
  newer can use it, even though Next.js requires a Go 1.24 toolchain. Next.js does
  not change the `go` line, and Go does not raise it in `-mod=readonly` builds, so
  raise an older `go` line to at least 1.21.

Other requirements and `go.sum` are left to Go. SDK discovery is offline: private
module and VCS settings from the shell or a user Go environment file do not enable
fetches. Explicit Go toolchain and cache locations are preserved. Versioned
replacements and Go workspaces are not supported.

## Static configuration

Next.js reads static configuration from Go entrypoints the way it reads
`route.ts` and `proxy.ts`.

### `route.go`

Like `route.ts` segment config exports, a route declares separate package-level
values. No SDK import is needed:

```go
package route

const MaxDuration = 30
```

`MaxDuration` is a positive integer literal in seconds, as a `const` or `var`,
untyped or with an integer type. `time.Duration` is rejected, because Go reads `30`
as 30 nanoseconds there. When omitted, the deployment platform default applies. `preferredRegion` is
deprecated for `route.ts` and not supported for `route.go`.

### `proxy.go`

Like `proxy.ts`'s `config` export, a proxy declares `var Config` using this
module's `proxy.Config`, `proxy.Matcher` and `proxy.Condition` types. Only
`Matcher` is supported; an omitted matcher matches all paths.

```go
package proxy

import "nextjs.org/go/proxy"

var Config = proxy.Config{
    Matcher: []proxy.Matcher{
        {Source: "/account/:path*"},
        {Source: "/special", Has: []proxy.Condition{{Type: "header", Key: "x-special"}}},
    },
}
```

`Config` must use keyed struct literals, string literals, and nested
`[]proxy.Matcher` / `[]proxy.Condition` literals. Named import aliases work.
`Locale: false` disables locale matching for a matcher; omit it for the default.
Matcher conditions and paths use the existing Next.js validation.

## Static analysis

Turbopack's Go parser reads handlers and static configuration only from the
entrypoint file. HTTP method handlers must be declared in `route.go`, and the
`Proxy` function must be declared in `proxy.go`. Sibling `.go` files compile with
the entrypoint and can provide helpers. Configuration values must be literals: calls,
environment reads, references to other variables or constants, arithmetic, and
other computed expressions are build errors. No application code is executed to discover
configuration, and runtime changes to these values do not configure Next.js.

## Root `layout.go`

Import `nextjs.org/go/layout` to render the root layout from Go. Declare a
`Layout` function with the `layout.LayoutFunc` shape; it returns a node tree
built with `layout.Html`, `layout.Div`, `layout.Text`, `props.Children` and
the other builders. Next.js converts that tree into the page's elements:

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

`ctx.Header` and `ctx.Cookie` read the incoming request,
`ctx.SetCookie` records cookies for the response, and
`ctx.Redirect(url)` / `ctx.NotFound()` abort rendering (the package-level
`layout.Redirect(url)` / `layout.NotFound()` helpers do the same). Nil
children and empty-valued attributes are dropped from the tree.
