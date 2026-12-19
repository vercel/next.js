# Switchyard

Switchyard is an experimental Go server in front of `next start`, enabled with `next start --experimental-new-server` or with the environment variable `__NEXT_EXPERIMENTAL_SWITCHYARD=1`. It owns the public port and forwards requests to the Node server on a private loopback port (`main.go`). Once Node has sent it the app's route table, it sends a request for a `route.go` handler that Node would pass on unchanged straight to the handler's Go worker instead (`direct.go`, with the decision in the `routing` package). The Node side is `packages/next/src/server/lib/switchyard.ts`.

## Matching `next start`

Switchyard aims to behave the way `next start` does without it: what a client receives and what the app's code sees should be the same. Matching is pragmatic. Each difference that remains is listed below, so a difference is a decision, not an accident.

Code that exists only to copy what Node does is marked with a `Node parity:` comment saying which behavior it copies, so it can be found and removed later.

## Differences from `next start`

What a client or the app sees differently with Switchyard on. Some are pinned by tests in `test/production/app-dir/switchyard`, which expect the two results side by side.

The list covers requests that Switchyard forwards to Node. What else differs for a request that it sends straight to a `route.go` worker isn't listed here yet; the comments in `direct.go` name the known cases.

### Responses

- **Reason phrases:** responses carry Go's standard reason phrase for their status, never the app's (`res.statusMessage`, or `statusText` on a route handler's `Response`). HTTP/2 and HTTP/3 don't send reason phrases at all.
- **`Date`:** every response carries one, also when the app turned it off with `res.sendDate = false`. RFC 9110 asks an origin server with a clock to send it.
- **Header names and order:** response headers are written with Go's capitalization (`Content-Type`), sorted by name.
- **`Transfer-Encoding: identity`** set by the app produces a `502`.
- **A body longer than its `Content-Length`** is cut to that length. Without Switchyard, the extra bytes reach the client.
- **Chunk boundaries** of a streamed response can differ, though the bytes are the same.

### Requests

- **Trailer fields** after a chunked request body don't reach the app: `req.trailers` is empty. A route handler's `Request` has no trailers either way.
- **Header names and order:** the app sees request headers with Go's capitalization, sorted by name, `Host` first, in `req.rawHeaders` and in the key order of `req.headers`. Values are unchanged.
- **More than 1000 header lines:** Switchyard answers Node's `431`. Node reads the first 1000 and drops the rest without an answer; Switchyard can't drop the same ones, because Go's parser doesn't keep the order of different headers.
- **Header size:** Node answers `431` as soon as its count reaches the limit, while the headers are still arriving. Switchyard applies Node's count once the headers are complete and answers Node's `431`. A request head larger than the limit plus about 5 KB (about 21 KB at the default limit), complete or not, gets Go's own `431` instead, with a plain-text body. A request within Node's limits stays below that size, unless it pads its header lines with extra spaces.
- **`Content-Length: 0`:** a `POST` or `PUT` without a body reaches the app with `content-length: 0`, and a `GET`, `HEAD`, `DELETE` or `OPTIONS` that sent `Content-Length: 0` reaches it without one.
- **Request targets:** an absolute-form target (`GET http://other.example/p`) reaches the app as the path, with the target's host as `Host`. An empty `Host` is replaced with Switchyard's public address.
- **Retries:** when Node closes a reused connection without answering a request with no body (`GET`, `HEAD`, `OPTIONS`, `TRACE`), Go's HTTP client sends the request again on a new connection.

### Connections

- **Idle keep-alive connections** close when the keep-alive timeout runs out. Node advertises the same timeout but keeps the connection about a second longer (`keepAliveTimeoutBuffer`).
- **Half-closed connections:** a client that sends its request and then closes its sending side gets `502 Bad Gateway`. Go's server can't tell that from a client that went away, and cancels the request either way, which is what stops a streamed response when a client leaves. Node answers it if the answer is ready at once, and drops a slower answer.
- **When Node can't be reached**, the client gets `502 Bad Gateway`. Without Switchyard there is no server to connect to.
- **A request body with broken chunked framing** gets `502 Bad Gateway` and closes the connection. Node answers `400` with `Connection: close`.
- **Log lines:** Switchyard writes a `proxy error` line to standard error for a failed request to Node, such as a broken request body or Node being unreachable, where Node writes nothing.
- **An early answer without a length to an upload** (a streamed response sent before the request body has arrived) ends at once, as in Node, but then the connection closes. Node reads the rest of the upload and keeps the connection open.
- **When Switchyard closes a connection on its own**, such as while shutting down, the response can carry Node's `Keep-Alive` header next to `Connection: close`.
- **HTTP/1.0 clients:** the status line reads `HTTP/1.0`. When the request asks for keep-alive, the connection stays open after any response with a known length; Node keeps it open only when the app set `Content-Length` itself. Responses carry the `Content-Length` Node computed, which Node leaves out for HTTP/1.0. A response after which the connection closes carries no `Connection: close`, and a connection that stays open gets no `Keep-Alive` header; Node sends both. The app sees `req.httpVersion` as `1.1`, the version Switchyard speaks to Node, instead of the client's `1.0`.

### Malformed and unusual requests

Go's HTTP parser accepts and refuses different requests than Node's:

- **Go accepts, Node answers `400`:** bare-LF line endings, folded header lines, `Content-Length` together with `Transfer-Encoding: chunked`, a repeated identical `Content-Length`, `HTTP/1.2`.
- **Go refuses, Node accepts:** a repeated `Host` (`400`), `Transfer-Encoding: gzip, chunked` (`501`), an `HTTP/2.0` request line (`505`), HTTP/0.9 (`400`).
- **Go's own error answers** have a plain-text body and can carry detail in the reason phrase (`400 Bad Request: missing required Host header`). Node's are empty with `Connection: close`.
- **Methods Node doesn't know** (`FOO`, lowercase `get`) get Node's `400`, but the connection stays open. `CONNECT` gets `502`; Node closes the connection.
- **`Expect` values other than `100-continue`** get Go's `417`, which closes the connection.

## Checks that need the raw request

Go's parser rewrites some of what a client sends before Switchyard's handler sees the request, so matching Node there needs a check on the raw request bytes, before Go's parser. Not built yet:

- rejecting bare-LF line endings, folded header lines, `Content-Length` together with `Transfer-Encoding`, and a repeated `Content-Length`, as Node does
- answering malformed requests with Node's bytes
- keeping the client's header capitalization and order for `req.rawHeaders`
