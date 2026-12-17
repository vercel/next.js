# native-page-go fixture

Experimental `page.go`: server-rendered (dynamic) pages rendered by a Go
worker (`nextjs.org/go/page`), wrapped by a normal TSX root layout with a
`'use client'` counter.

- `app/go/page.go` — static Go page; echoes a request header; `?go=redirect`,
  `?go=notfound`, and `?go=setcookie` exercise control flow.
- `app/go/[id]/page.go` — dynamic Go page; echoes the `id` param and `q`
  search param.
- `app/layout.tsx` — TSX root layout (`data-tsx-root`) with the counter.

Run: `pnpm test-dev-turbo test/e2e/app-dir/native-page-go/` or
`pnpm test-start-turbo test/e2e/app-dir/native-page-go/`.
Requires Turbopack, `experimental.goRoutes: true`, and a Go toolchain
(`TURBOPACK_GO` or `go` on PATH).
