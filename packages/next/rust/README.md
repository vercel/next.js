# Next.js Rust SDK

The `nextjs` crate is the Rust SDK for experimental `route.rs` Route Handlers. It ships
inside the installed `next` package, in the `rust` directory. It has no dependencies:
it uses only the Rust standard library, and needs Rust 1.70 or newer (the crate's declared
`rust-version`).

A `route.rs` file defines one public function per HTTP method. Each takes a `Request` and
returns a `Response`:

```rust
use nextjs::{Request, Response};

pub fn GET(req: &Request) -> Response {
    Response::new(200)
        .header("content-type", "application/json")
        .body(r#"{"message":"Hello from Rust!"}"#)
}
```

A program generated for Next.js serves these functions. Application code uses only
`Request`, `Response` and `Handler`. The crate also holds the worker runtime that program
calls, so it can be tested with `cargo test` without Next.js present.

This crate is the SDK and the worker runtime only. Finding `route.rs` files, compiling them
and the `experimental.rustRoutes` flag are separate from it. With that flag on, Next.js
compiles each `route.rs` against this crate.

## API

### `Request`

| Method               | Behavior                                                                               |
| -------------------- | -------------------------------------------------------------------------------------- |
| `method()`           | The HTTP method. A `HEAD` request served by the `GET` handler reports `"HEAD"`.        |
| `path()`             | The path as sent: percent-encoded, without the query. It includes any `basePath`.      |
| `query(name)`        | The first value of a query parameter, percent-decoded, or `None`.                      |
| `query_all(name)`    | Every value of a query parameter, in order.                                            |
| `header(name)`       | The first value of a header. The name is matched without regard to case.               |
| `headers()`          | Every header as `(name, value)` pairs, in order received, with lowercase names.        |
| `param(name)`        | A decoded route parameter. Catch-all segments are joined with `/`. `None` when absent. |
| `param_values(name)` | The individual decoded segments of a route parameter, or `None` when absent.           |
| `body()`             | The request body bytes. The whole body is read before the handler runs.                |

Next.js selects the handler after routing, rewrites and `proxy.ts` processing. The handler
receives the final destination URL, including its query and any `basePath`. The private
headers Next.js uses to route the request are removed before the handler runs.

Query strings decode like `application/x-www-form-urlencoded`: `+` is a space, and a pair
with an invalid escape or a `;` is ignored. Bytes that are not valid UTF-8 in a query value
or a header value become U+FFFD.

### `Response`

| Method                  | Behavior                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `Response::new(status)` | A response with no headers and an empty body. A status outside 200 to 599 is sent as `500`.                       |
| `.header(name, value)`  | Appends a header. Call it again with the same name to send several fields, such as multiple `Set-Cookie` headers. |
| `.body(bytes)`          | Sets the body from a `&str`, `String`, `&[u8]` or `Vec<u8>`.                                                      |

The SDK sets `content-length`, `transfer-encoding` and `connection`. Values a handler sets
for them are ignored, except that a `HEAD` response may set `content-length`. A `204` or
`304` response carries no body. Header names and values are sanitized, so a handler cannot
split a response.

### HTTP methods

Define top-level `pub fn GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD` or `OPTIONS`
functions of type `fn(&Request) -> Response`.

| Method                                    | Behavior                                                                                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| A method with a matching function         | Invoke that function.                                                                                                                    |
| `HEAD` without a `HEAD` function          | Invoke `GET` if defined, with `req.method() == "HEAD"`. The response has the headers and `content-length` but no body. Otherwise, `405`. |
| `OPTIONS` without an `OPTIONS` function   | Return `204` with an alphabetically sorted `Allow` header listing declared methods, plus `OPTIONS`, and `HEAD` when `GET` is defined.    |
| Other methods without a matching function | Return `405` with an `Allow` header.                                                                                                     |

For example, a route defining `GET` and `POST` answers `OPTIONS` with
`Allow: GET, HEAD, OPTIONS, POST`.

### Parameters

`param(name)` returns the decoded value and `param_values(name)` returns each decoded
segment. Every path segment is percent-decoded once. Use `param_values` to tell an encoded
slash inside a segment from the separator between catch-all segments.

| Route                           | URL             | `param("slug")` | `param_values("slug")` |
| ------------------------------- | --------------- | --------------- | ---------------------- |
| `app/items/[slug]/route.rs`     | `/items/a`      | `Some("a")`     | `Some(["a"])`          |
| `app/blog/[...slug]/route.rs`   | `/blog/a/b`     | `Some("a/b")`   | `Some(["a", "b"])`     |
| `app/blog/[...slug]/route.rs`   | `/blog/a%2Fb/c` | `Some("a/b/c")` | `Some(["a/b", "c"])`   |
| `app/blog/[[...slug]]/route.rs` | `/blog`         | `None`          | `None`                 |

A path that does not fit the route is answered `404`. A segment with an invalid
percent-escape, or that is not valid UTF-8, is answered `400`. These are the same rules the
Go worker applies, and the table above is asserted by this crate's tests.

## Limits

Handlers run on a thread per connection, so they are ordinary blocking functions and any
state they share must be `Sync`. Keep the default `panic = "unwind"` in the build profile:
a handler panic is caught, logged to stderr as `native route panic:` and aborts only that
connection, which `panic = "abort"` would turn into a process exit.

- **No streaming.** The request body is read in full before the handler runs, and the
  response is sent with a `content-length` after the handler returns. Server-sent events
  and flushing partial responses are not supported.
- **Request head:** at most 64 KiB of request line and headers. More is answered `431`.
- **Request body:** at most 32 MiB, sized or chunked. More is answered `413`, before the
  body is read when its length is declared.
- **Connections:** at most 1024 at once. More are answered `503`.
- **Stalls:** a request that sends no bytes for 60 seconds is closed. An idle keep-alive
  connection between requests is not.
- **Shutdown:** when stdin reaches end of file the worker stops listening, lets in-flight
  requests finish for up to 20 seconds, and exits with status 0. Next.js kills a worker
  that takes longer than 21 seconds.
- **HTTP/1.1 only, strict.** Each line must end in CRLF. Malformed requests are answered
  `400` and the connection closes. A request with both `content-length` and
  `transfer-encoding`, or a transfer coding other than `chunked` (`501`), is rejected.
  WebSocket upgrades are unsupported, and request trailers are read and discarded.
  HTTP/1.0 clients get one response per connection.
- **Standard library only.** The crate has no dependencies and builds offline. Third-party
  crates are not supported in this version.

## The worker contract

The generated program calls one function, `nextjs::__private::serve(routes)`, with a table
of `Route { id, pattern, methods }`. `id` is the route ID without `basePath`, such as
`/users/[id]`. `pattern` is the `basePath` plus the ID, and the request path is matched
against it to read parameters. `serve` implements the same worker contract as the Go worker
(`go_routes_main.go`), including its wire names:

- It requires `__NEXT_GO_TOKEN` and exits with status 1 and a message if it is missing.
  The variable is removed from the environment after it is read.
- It listens on `127.0.0.1:0` and prints `\x1eNEXT_GO_READY:<token>:<port>\n` to stdout.
- Every request needs the header `x-next-internal-go-token` equal to the token (compared in
  constant time) or it is answered `403`. Exactly one `x-matched-path` header must equal a
  route ID, or the answer is `404`. The path is then matched against the route's pattern
  (`404` or `400`), and only then is the method dispatched. Both headers are removed before
  the handler sees the request.
- A request that fails these checks is answered without reading its body, and its
  connection closes.

`__private` is not part of the route API and can change without notice.

## Testing

```sh
cargo test --manifest-path packages/next/rust/Cargo.toml
```

The unit tests cover request parsing, the parameter table, the method rules and the limits
without a network. `tests/protocol.rs` starts `examples/hello.rs` as a process and checks
the ready line, authentication, framing, panic isolation and shutdown over real sockets.
`tests/live.rs` runs `tests/drive.mjs`, which drives the same executable the way Next.js
does, with Node's keep-alive `http.Agent`, so Node must be on `PATH`. It prints the p50
latency of 200 sequential keep-alive requests; run it with `-- --nocapture` to see it.
