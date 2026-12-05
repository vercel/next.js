//! The worker: listens on loopback, authenticates and routes each request the way
//! Next.js sends it, runs handlers, and shuts down when stdin closes.
//!
//! The contract is the one `go_routes_main.go` implements and
//! `native-route.external.ts` speaks. Wire names such as `__NEXT_GO_TOKEN` are shared
//! with the Go worker unchanged.

use std::{
    any::Any,
    collections::{BTreeSet, HashMap},
    io::{self, BufRead, BufReader, Read, Write},
    net::{Shutdown, SocketAddr, TcpListener, TcpStream},
    panic::{AssertUnwindSafe, catch_unwind},
    process,
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

use crate::{
    Handler, Request,
    http::{self, BodyKind, Framing, Head, Limits},
    params::{self, PathMatch, Segment},
};

const TOKEN_ENV: &str = "__NEXT_GO_TOKEN";
const TOKEN_HEADER: &str = "x-next-internal-go-token";
const MATCHED_PATH_HEADER: &str = "x-matched-path";

/// The most connections served at once. More are answered with 503.
const MAX_CONNECTIONS: usize = 1024;
/// How long a request may stall, with no bytes arriving, before its connection is closed.
const STALL_TIMEOUT: Duration = Duration::from_secs(60);
/// How long shutdown waits for in-flight requests. The Node side kills the worker at 21 s.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a connection that is closing keeps reading, so the peer sees the response
/// instead of a reset caused by unread request bytes.
const LINGER: Duration = Duration::from_secs(1);

/// One route of a program. The generated entrypoint builds a table of these.
pub struct Route {
    /// The route ID without `basePath`, such as `/users/[id]`. Next.js sends it in
    /// `x-matched-path` to select the route.
    pub id: &'static str,
    /// `basePath` plus the route ID. The request path is matched against it to read
    /// parameters.
    pub pattern: &'static str,
    /// The method each declared handler serves, such as `("GET", handler)`.
    pub methods: &'static [(&'static str, Handler)],
}

struct CompiledRoute {
    pattern: Vec<Segment>,
    methods: Vec<(&'static str, Handler)>,
    /// The `Allow` header: declared methods plus `OPTIONS`, and `HEAD` when `GET` exists.
    allow: String,
}

enum Dispatch {
    Run(Handler),
    /// `OPTIONS` without a handler: answer 204 with `Allow`.
    Options,
    NotAllowed,
}

impl CompiledRoute {
    fn new(route: &Route) -> Self {
        let methods: Vec<(&'static str, Handler)> = route.methods.to_vec();
        let mut allow: BTreeSet<&str> = methods.iter().map(|(method, _)| *method).collect();
        allow.insert("OPTIONS");
        if allow.contains("GET") {
            allow.insert("HEAD");
        }
        Self {
            pattern: params::parse_pattern(route.pattern),
            methods,
            allow: allow.into_iter().collect::<Vec<_>>().join(", "),
        }
    }

    fn declared(&self, method: &str) -> Option<Handler> {
        // If a method is declared twice, the last one wins, as in a map.
        self.methods
            .iter()
            .rev()
            .find(|(name, _)| *name == method)
            .map(|(_, handler)| *handler)
    }

    fn dispatch(&self, method: &str) -> Dispatch {
        if let Some(handler) = self.declared(method) {
            return Dispatch::Run(handler);
        }
        match method {
            // HEAD falls back to GET; the response body is dropped when written.
            "HEAD" => self
                .declared("GET")
                .map_or(Dispatch::NotAllowed, Dispatch::Run),
            "OPTIONS" => Dispatch::Options,
            _ => Dispatch::NotAllowed,
        }
    }
}

#[derive(Default)]
struct State {
    connections: usize,
    active: usize,
    shutting_down: bool,
}

/// Counts connections and in-flight requests, and drives shutdown.
#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    idle: Condvar,
}

impl Shared {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        // Nothing that holds this lock can panic, but a poisoned lock must not hang shutdown.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn open_connection(&self, max: usize) -> bool {
        let mut state = self.lock();
        if state.connections >= max {
            return false;
        }
        state.connections += 1;
        true
    }

    fn close_connection(&self) {
        self.lock().connections -= 1;
    }

    /// Counts a request as in flight. `false` once shutdown has begun.
    fn begin_request(&self) -> bool {
        let mut state = self.lock();
        if state.shutting_down {
            return false;
        }
        state.active += 1;
        true
    }

    fn end_request(&self) {
        let mut state = self.lock();
        state.active -= 1;
        if state.active == 0 {
            self.idle.notify_all();
        }
    }

    fn is_shutting_down(&self) -> bool {
        self.lock().shutting_down
    }

    fn begin_shutdown(&self) {
        self.lock().shutting_down = true;
    }

    /// Waits until no request is in flight. `false` if `timeout` passes first.
    fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut state = self.lock();
        while state.active > 0 {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            state = self
                .idle
                .wait_timeout(state, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        true
    }
}

struct ConnectionSlot(Arc<Context>);

impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        self.0.shared.close_connection();
    }
}

struct InFlight<'a>(&'a Shared);

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.0.end_request();
    }
}

struct Context {
    token: String,
    routes: HashMap<&'static str, CompiledRoute>,
    limits: Limits,
    max_connections: usize,
    stall_timeout: Duration,
    drain_timeout: Duration,
    shared: Shared,
}

impl Context {
    fn new(token: String, routes: &'static [Route]) -> Self {
        Self {
            token,
            routes: routes
                .iter()
                .map(|route| (route.id, CompiledRoute::new(route)))
                .collect(),
            limits: Limits::default(),
            max_connections: MAX_CONNECTIONS,
            stall_timeout: STALL_TIMEOUT,
            drain_timeout: DRAIN_TIMEOUT,
            shared: Shared::default(),
        }
    }
}

/// Compares in time that does not depend on where the inputs first differ.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut difference = 0u8;
    for (x, y) in a.iter().zip(b) {
        difference |= std::hint::black_box(x ^ y);
    }
    difference == 0
}

#[derive(Debug, PartialEq, Eq)]
enum Next {
    KeepAlive,
    Close,
}

/// A plain-text error in the style of Go's `http.Error`, sent before the connection closes.
fn reject<W: Write>(w: &mut W, status: u16, text: &str, head_only: bool) -> io::Result<Next> {
    let headers = [
        (
            "content-type".to_owned(),
            "text/plain; charset=utf-8".to_owned(),
        ),
        ("x-content-type-options".to_owned(), "nosniff".to_owned()),
    ];
    let body = format!("{text}\n");
    http::write_response(
        w,
        status,
        &headers,
        body.as_bytes(),
        Framing {
            head_only,
            close: true,
        },
    )?;
    Ok(Next::Close)
}

fn panic_message(payload: &(dyn Any + Send)) -> &str {
    if let Some(message) = payload.downcast_ref::<&str>() {
        message
    } else if let Some(message) = payload.downcast_ref::<String>() {
        message
    } else {
        "non-string panic payload"
    }
}

/// Reads and answers one request.
///
/// `Ok(Close)` and `Ok(KeepAlive)` say what to do with the connection after a response was
/// written. `Err` means the connection must be dropped without writing anything more: the
/// peer went away, or a handler panicked.
///
/// The order matches the Go worker: token, then `x-matched-path`, then the path, then the
/// method. Everything before the method is decided from the head alone, so a peer that
/// cannot authenticate never makes the worker read its body.
fn exchange<R: BufRead, W: Write>(ctx: &Context, r: &mut R, w: &mut W) -> io::Result<Next> {
    let head = match http::read_head(r, &ctx.limits) {
        Ok(head) => head,
        Err(http::Error::Io(error)) => return Err(error),
        Err(error) => return reject_protocol_error(w, &error),
    };
    let head_only = head.method == "HEAD";

    let authenticated = head
        .single(TOKEN_HEADER)
        .is_some_and(|token| constant_time_eq(token.as_bytes(), ctx.token.as_bytes()));
    if !authenticated {
        return reject(w, 403, "Forbidden", head_only);
    }
    let route = head
        .single(MATCHED_PATH_HEADER)
        .and_then(|id| ctx.routes.get(id));
    let Some(route) = route else {
        return reject(w, 404, "404 page not found", head_only);
    };

    let (path, raw_query) = head.target.split_once('?').unwrap_or((&head.target, ""));
    let route_params = match params::match_path(&route.pattern, path) {
        PathMatch::Matched(route_params) => route_params,
        PathMatch::NoMatch => return reject(w, 404, "404 page not found", head_only),
        PathMatch::Invalid => return reject(w, 400, "Invalid route parameters", head_only),
    };

    if head.expects_continue() && head.body != BodyKind::None {
        w.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        w.flush()?;
    }
    let body = match http::read_body(r, head.body, ctx.limits.body) {
        Ok(body) => body,
        Err(http::Error::Io(error)) => return Err(error),
        Err(error) => return reject_protocol_error(w, &error),
    };

    let wants_close = head.wants_close();
    let (status, headers, body) = match route.dispatch(&head.method) {
        Dispatch::Options => (
            204,
            vec![("allow".to_owned(), route.allow.clone())],
            Vec::new(),
        ),
        Dispatch::NotAllowed => (
            405,
            vec![("allow".to_owned(), route.allow.clone())],
            Vec::new(),
        ),
        Dispatch::Run(handler) => {
            let query = params::parse_query(raw_query);
            let Head {
                method,
                mut target,
                mut headers,
                ..
            } = head;
            // Handlers do not see the private transport and routing metadata.
            headers.retain(|(name, _)| name != TOKEN_HEADER && name != MATCHED_PATH_HEADER);
            target.truncate(target.find('?').unwrap_or(target.len()));
            let request = Request {
                method,
                path: target,
                query,
                headers,
                params: route_params,
                body,
            };
            match catch_unwind(AssertUnwindSafe(|| handler(&request))) {
                Ok(response) => (response.status, response.headers, response.body),
                Err(payload) => {
                    eprintln!("native route panic: {}", panic_message(payload.as_ref()));
                    // Abort this connection without a response, like Go's http.ErrAbortHandler.
                    return Err(io::Error::new(
                        io::ErrorKind::ConnectionAborted,
                        "handler panicked",
                    ));
                }
            }
        }
    };
    // Decided after the handler ran: a request in flight when shutdown begins is the
    // last one its connection serves.
    let close = wants_close || ctx.shared.is_shutting_down();
    http::write_response(w, status, &headers, &body, Framing { head_only, close })?;
    Ok(if close { Next::Close } else { Next::KeepAlive })
}

fn reject_protocol_error<W: Write>(w: &mut W, error: &http::Error) -> io::Result<Next> {
    match error.response() {
        Some((status, text)) => reject(w, status, &text, false),
        None => Ok(Next::Close),
    }
}

/// Closes after a response whose request was not fully read. Shutting down the write side
/// first and then draining the read side avoids a TCP reset that could discard the
/// response before the peer reads it.
fn close_gracefully(stream: &TcpStream, reader: &mut BufReader<&TcpStream>) {
    let _ = stream.shutdown(Shutdown::Write);
    let deadline = Instant::now() + LINGER;
    let mut sink = [0u8; 8192];
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        let _ = stream.set_read_timeout(Some(remaining));
        match reader.read(&mut sink) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
}

fn run_connection(ctx: &Context, stream: TcpStream) {
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::new(&stream);
    let mut writer = &stream;
    loop {
        // Between requests a keep-alive connection may idle for as long as the peer likes.
        let _ = stream.set_read_timeout(None);
        match reader.fill_buf() {
            Ok(buffered) if !buffered.is_empty() => {}
            _ => return,
        }
        if !ctx.shared.begin_request() {
            return;
        }
        let in_flight = InFlight(&ctx.shared);
        let _ = stream.set_read_timeout(Some(ctx.stall_timeout));
        let result = exchange(ctx, &mut reader, &mut writer);
        drop(in_flight);
        match result {
            Ok(Next::KeepAlive) => {}
            Ok(Next::Close) => return close_gracefully(&stream, &mut reader),
            Err(_) => return,
        }
    }
}

fn exit_with(message: &str) -> ! {
    eprintln!("{message}");
    process::exit(1)
}

/// Runs when stdin closes: stops accepting, waits for in-flight requests, exits.
fn shut_down_on_stdin_eof(ctx: &Context, port: u16) {
    let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
    ctx.shared.begin_shutdown();
    // Wake the accept loop so it stops listening.
    let _ = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_secs(1),
    );
    ctx.shared.wait_idle(ctx.drain_timeout);
    process::exit(0)
}

/// The worker entry point. Never returns: the process exits when stdin closes.
///
/// Next.js starts the worker with `__NEXT_GO_TOKEN` set, reads the ready line from
/// stdout, and sends every request with the token and the matched route ID.
pub fn serve(routes: &'static [Route]) -> ! {
    let token = match std::env::var(TOKEN_ENV) {
        Ok(token) if !token.is_empty() => token,
        _ => exit_with("native route must be started by Next.js"),
    };
    // Handlers, and any process they start, have no use for the token.
    std::env::remove_var(TOKEN_ENV);
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(listener) => listener,
        Err(error) => exit_with(&format!("native route could not listen: {error}")),
    };
    let port = match listener.local_addr() {
        Ok(address) => address.port(),
        Err(error) => exit_with(&format!("native route could not read its port: {error}")),
    };
    let ctx = Arc::new(Context::new(token, routes));

    let watcher = Arc::clone(&ctx);
    if let Err(error) = thread::Builder::new()
        .name("native-route-stdin".into())
        .spawn(move || shut_down_on_stdin_eof(&watcher, port))
    {
        exit_with(&format!("native route could not start: {error}"));
    }

    let ready = format!("\x1eNEXT_GO_READY:{}:{}\n", ctx.token, port);
    let mut stdout = io::stdout().lock();
    if let Err(error) = stdout
        .write_all(ready.as_bytes())
        .and_then(|()| stdout.flush())
    {
        exit_with(&format!(
            "native route could not write its ready line: {error}"
        ));
    }
    drop(stdout);

    accept_loop(&ctx, listener);
    // Shutdown is under way on the stdin thread, which exits the process.
    loop {
        thread::park();
    }
}

fn accept_loop(ctx: &Arc<Context>, listener: TcpListener) {
    for stream in listener.incoming() {
        if ctx.shared.is_shutting_down() {
            return;
        }
        let mut stream = match stream {
            Ok(stream) => stream,
            Err(_) => {
                // For example, out of file descriptors. Do not spin.
                thread::sleep(Duration::from_millis(5));
                continue;
            }
        };
        if !ctx.shared.open_connection(ctx.max_connections) {
            let _ = http::write_response(
                &mut stream,
                503,
                &[],
                &[],
                Framing {
                    head_only: false,
                    close: true,
                },
            );
            continue;
        }
        let slot = ConnectionSlot(Arc::clone(ctx));
        // If the thread cannot start, dropping the closure releases the slot and the stream.
        let _ = thread::Builder::new()
            .name("native-route-connection".into())
            .spawn(move || {
                let slot = slot;
                run_connection(&slot.0, stream);
            });
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::{
        Response,
        reply::{Reply, parse_replies},
    };

    const TOKEN: &str = "0123456789abcdef";

    mod handlers {
        use crate::{Request, Response};

        pub fn echo(req: &Request) -> Response {
            Response::new(200).body(format!(
                "{} {} {}",
                req.method(),
                req.path(),
                String::from_utf8_lossy(req.body())
            ))
        }

        pub fn created(req: &Request) -> Response {
            Response::new(201).body(req.body().to_vec())
        }

        pub fn params(req: &Request) -> Response {
            let show = |name: &str| match (req.param(name), req.param_values(name)) {
                (Some(joined), Some(values)) => format!("{joined:?}={values:?}"),
                _ => "none".to_owned(),
            };
            Response::new(200).body(format!("{}|{}", show("slug"), show("id")))
        }

        pub fn headers(req: &Request) -> Response {
            let names: Vec<&str> = req.headers().iter().map(|(n, _)| n.as_str()).collect();
            Response::new(200).body(names.join(","))
        }

        pub fn query(req: &Request) -> Response {
            Response::new(200).body(format!(
                "{:?}|{:?}|{:?}",
                req.query("a"),
                req.query_all("a"),
                req.query("missing")
            ))
        }

        pub fn panics(_: &Request) -> Response {
            panic!("boom")
        }

        pub fn head_override(_: &Request) -> Response {
            Response::new(200).header("x-handler", "head")
        }

        pub fn options_override(_: &Request) -> Response {
            Response::new(200).header("x-handler", "options")
        }

        pub fn cookies(_: &Request) -> Response {
            Response::new(200)
                .header("set-cookie", "a=1")
                .header("set-cookie", "b=2")
        }
    }

    static ROUTES: &[Route] = &[
        Route {
            id: "/api/hello",
            pattern: "/api/hello",
            methods: &[("GET", handlers::echo), ("POST", handlers::created)],
        },
        Route {
            id: "/items/[id]",
            pattern: "/items/[id]",
            methods: &[("GET", handlers::params)],
        },
        Route {
            id: "/blog/[...slug]",
            pattern: "/blog/[...slug]",
            methods: &[("GET", handlers::params)],
        },
        Route {
            id: "/docs/[[...slug]]",
            pattern: "/docs/[[...slug]]",
            methods: &[("GET", handlers::params)],
        },
        // The route ID has no basePath, the pattern does.
        Route {
            id: "/users/[id]",
            pattern: "/base/users/[id]",
            methods: &[("GET", handlers::params)],
        },
        Route {
            id: "/api/headers",
            pattern: "/api/headers",
            methods: &[("GET", handlers::headers)],
        },
        Route {
            id: "/api/query",
            pattern: "/api/query",
            methods: &[("GET", handlers::query)],
        },
        Route {
            id: "/api/panic",
            pattern: "/api/panic",
            methods: &[("GET", handlers::panics)],
        },
        Route {
            id: "/api/custom",
            pattern: "/api/custom",
            methods: &[
                ("GET", handlers::echo),
                ("HEAD", handlers::head_override),
                ("OPTIONS", handlers::options_override),
            ],
        },
        Route {
            id: "/api/get-head",
            pattern: "/api/get-head",
            methods: &[("GET", handlers::echo), ("HEAD", handlers::head_override)],
        },
        Route {
            id: "/api/post-only",
            pattern: "/api/post-only",
            methods: &[("POST", handlers::created)],
        },
        Route {
            id: "/api/cookies",
            pattern: "/api/cookies",
            methods: &[("GET", handlers::cookies)],
        },
    ];

    fn context() -> Context {
        Context::new(TOKEN.to_owned(), ROUTES)
    }

    /// A request as Next.js sends it: with the token and the matched route ID.
    fn request(method: &str, path: &str, matched: &str, extra: &str) -> String {
        format!(
            "{method} {path} HTTP/1.1\r\nhost: x\r\n{TOKEN_HEADER}: \
             {TOKEN}\r\n{MATCHED_PATH_HEADER}: {matched}\r\n{extra}\r\n"
        )
    }

    /// Feeds raw bytes through the worker the way a connection would, answering every
    /// request until the input ends or a connection must close.
    struct Answers {
        replies: Vec<Reply>,
        next: Option<Next>,
        error: Option<io::Error>,
    }

    fn answer_with(ctx: &Context, input: &[u8]) -> Answers {
        let mut reader = Cursor::new(input.to_vec());
        let mut out = Vec::new();
        let (mut next, mut error) = (None, None);
        while reader.position() < input.len() as u64 {
            match exchange(ctx, &mut reader, &mut out) {
                Ok(Next::KeepAlive) => next = Some(Next::KeepAlive),
                Ok(Next::Close) => {
                    next = Some(Next::Close);
                    break;
                }
                Err(e) => {
                    error = Some(e);
                    break;
                }
            }
        }
        Answers {
            replies: parse_replies(&out, input.starts_with(b"HEAD ")),
            next,
            error,
        }
    }

    fn answer(input: &str) -> Answers {
        answer_with(&context(), input.as_bytes())
    }

    fn one(input: &str) -> Reply {
        let mut run = answer(input);
        assert_eq!(run.replies.len(), 1, "{:?}", run.replies);
        run.replies.remove(0)
    }

    fn get(path: &str, matched: &str) -> Reply {
        one(&request("GET", path, matched, ""))
    }

    #[test]
    fn answers_a_request_and_strips_the_private_headers() {
        let reply = one(&request("GET", "/api/hello?x=1", "/api/hello", ""));
        assert_eq!(reply.status, 200);
        assert_eq!(reply.text(), "GET /api/hello ");
        let reply = get("/api/headers", "/api/headers");
        assert_eq!(reply.text(), "host");
    }

    #[test]
    fn rejects_a_wrong_or_missing_token_with_403() {
        let wrong = format!(
            "GET /api/hello HTTP/1.1\r\n{TOKEN_HEADER}: nope\r\n{MATCHED_PATH_HEADER}: \
             /api/hello\r\n\r\n"
        );
        let missing =
            format!("GET /api/hello HTTP/1.1\r\n{MATCHED_PATH_HEADER}: /api/hello\r\n\r\n");
        let twice = format!(
            "GET /api/hello HTTP/1.1\r\n{TOKEN_HEADER}: {TOKEN}\r\n{TOKEN_HEADER}: \
             {TOKEN}\r\n{MATCHED_PATH_HEADER}: /api/hello\r\n\r\n"
        );
        let prefix = format!(
            "GET /api/hello HTTP/1.1\r\n{TOKEN_HEADER}: {}\r\n{MATCHED_PATH_HEADER}: \
             /api/hello\r\n\r\n",
            &TOKEN[..TOKEN.len() - 1]
        );
        for input in [wrong, missing, twice, prefix] {
            let reply = one(&input);
            assert_eq!(reply.status, 403, "{input}");
            assert_eq!(reply.text(), "Forbidden\n");
            assert_eq!(reply.header("connection"), Some("close"));
        }
    }

    #[test]
    fn checks_the_token_before_anything_else() {
        // A bad token with an unknown route is still 403, not 404.
        let input = format!(
            "GET /nope HTTP/1.1\r\n{TOKEN_HEADER}: nope\r\n{MATCHED_PATH_HEADER}: /nope\r\n\r\n"
        );
        assert_eq!(one(&input).status, 403);
    }

    #[test]
    fn rejects_a_missing_unknown_or_repeated_matched_path_with_404() {
        let missing = format!("GET /api/hello HTTP/1.1\r\n{TOKEN_HEADER}: {TOKEN}\r\n\r\n");
        let twice = format!(
            "GET /api/hello HTTP/1.1\r\n{TOKEN_HEADER}: {TOKEN}\r\n{MATCHED_PATH_HEADER}: \
             /api/hello\r\n{MATCHED_PATH_HEADER}: /api/hello\r\n\r\n"
        );
        for input in [missing, twice] {
            assert_eq!(one(&input).status, 404, "{input}");
        }
        assert_eq!(get("/api/hello", "/api/other").status, 404);
        // The ID is looked up exactly: the request path never selects a route.
        assert_eq!(get("/api/hello", "/api/hello/").status, 404);
        assert_eq!(get("/api/hello", "/API/HELLO").status, 404);
        assert_eq!(get("/api/hello", "/items/%5Bid%5D").status, 404);
        assert_eq!(get("/api/hello", "").status, 404);
        assert_eq!(get("/api/hello", "/api/hello").status, 200);
    }

    #[test]
    fn a_rejected_request_never_has_its_body_read() {
        // 100 bytes of body follow a rejected head. They stay unread, so the connection
        // closes instead of misreading them as the next request.
        let input = format!(
            "POST /api/hello HTTP/1.1\r\n{TOKEN_HEADER}: nope\r\ncontent-length: 100\r\n\r\n{}",
            "x".repeat(100)
        );
        let run = answer(&input);
        assert_eq!(run.replies.len(), 1);
        assert_eq!(run.replies[0].status, 403);
        assert_eq!(run.next, Some(Next::Close));
    }

    #[test]
    fn decodes_route_parameters_like_the_go_worker() {
        assert_eq!(get("/items/a", "/items/[id]").text(), "none|\"a\"=[\"a\"]");
        assert_eq!(
            get("/blog/a/b", "/blog/[...slug]").text(),
            "\"a/b\"=[\"a\", \"b\"]|none"
        );
        assert_eq!(
            get("/blog/a%2Fb/c", "/blog/[...slug]").text(),
            "\"a/b/c\"=[\"a/b\", \"c\"]|none"
        );
        assert_eq!(get("/docs", "/docs/[[...slug]]").text(), "none|none");
        assert_eq!(
            get("/docs/x/y", "/docs/[[...slug]]").text(),
            "\"x/y\"=[\"x\", \"y\"]|none"
        );
        // The pattern carries the basePath; the matched ID does not.
        assert_eq!(
            get("/base/users/7", "/users/[id]").text(),
            "none|\"7\"=[\"7\"]"
        );
        assert_eq!(get("/users/7", "/users/[id]").status, 404);
    }

    #[test]
    fn path_problems_are_404_or_400() {
        assert_eq!(get("/items", "/items/[id]").status, 404);
        assert_eq!(get("/items/a/b", "/items/[id]").status, 404);
        assert_eq!(get("/blog", "/blog/[...slug]").status, 404);
        assert_eq!(get("/other/a", "/items/[id]").status, 404);
        assert_eq!(get("/items//a", "/items/[id]").status, 404);
        let invalid = get("/items/%zz", "/items/[id]");
        assert_eq!(invalid.status, 400);
        assert_eq!(invalid.text(), "Invalid route parameters\n");
        assert_eq!(get("/items/%ff", "/items/[id]").status, 400);
    }

    #[test]
    fn a_path_mismatch_is_decided_before_the_method() {
        let reply = one(&request("DELETE", "/items", "/items/[id]", ""));
        assert_eq!(reply.status, 404);
    }

    #[test]
    fn declared_methods_run_their_handlers() {
        let input = request("POST", "/api/hello", "/api/hello", "content-length: 5\r\n") + "hello";
        let reply = one(&input);
        assert_eq!(reply.status, 201);
        assert_eq!(reply.body, b"hello");
        let reply = get("/api/hello", "/api/hello");
        assert_eq!(reply.text(), "GET /api/hello ");
    }

    #[test]
    fn head_falls_back_to_get_with_the_head_method_and_no_body() {
        let reply = one(&request("HEAD", "/api/hello", "/api/hello", ""));
        assert_eq!(reply.status, 200);
        // The GET handler ran, saw the HEAD method, and its body size is still reported.
        assert_eq!(reply.header("content-length"), Some("16"));
        assert!(reply.body.is_empty());
        let reply = one(&request("HEAD", "/blog/a", "/blog/[...slug]", ""));
        assert_eq!(reply.status, 200);
    }

    #[test]
    fn head_without_a_get_is_405() {
        let reply = one(&request("HEAD", "/api/post-only", "/api/post-only", ""));
        assert_eq!(reply.status, 405);
        assert!(reply.body.is_empty());
    }

    #[test]
    fn a_declared_head_or_options_handler_wins_over_the_defaults() {
        let reply = one(&request("HEAD", "/api/custom", "/api/custom", ""));
        assert_eq!(reply.header("x-handler"), Some("head"));
        let reply = one(&request("OPTIONS", "/api/custom", "/api/custom", ""));
        assert_eq!(reply.status, 200);
        assert_eq!(reply.header("x-handler"), Some("options"));
    }

    #[test]
    fn options_without_a_handler_is_204_with_a_sorted_allow() {
        let reply = one(&request("OPTIONS", "/api/hello", "/api/hello", ""));
        assert_eq!(reply.status, 204);
        assert_eq!(reply.header("allow"), Some("GET, HEAD, OPTIONS, POST"));
        assert!(reply.body.is_empty());
        assert_eq!(reply.header("content-length"), None);
        // HEAD is listed only when GET exists.
        let reply = one(&request("OPTIONS", "/api/post-only", "/api/post-only", ""));
        assert_eq!(reply.header("allow"), Some("OPTIONS, POST"));
        // A declared HEAD is not listed twice.
        let reply = one(&request("OPTIONS", "/api/get-head", "/api/get-head", ""));
        assert_eq!(reply.header("allow"), Some("GET, HEAD, OPTIONS"));
    }

    #[test]
    fn other_methods_are_405() {
        for method in ["PUT", "DELETE", "PATCH", "TRACE", "get", "BREW"] {
            let reply = one(&request(method, "/api/hello", "/api/hello", ""));
            assert_eq!(reply.status, 405, "{method}");
            assert_eq!(reply.header("allow"), Some("GET, HEAD, OPTIONS, POST"));
            assert!(reply.body.is_empty());
        }
    }

    #[test]
    fn query_values_are_decoded() {
        let reply = get("/api/query?a=1&a=b%20c&a=d+e&x=%zz", "/api/query");
        assert_eq!(reply.text(), "Some(\"1\")|[\"1\", \"b c\", \"d e\"]|None");
    }

    #[test]
    fn repeated_response_headers_stay_separate() {
        let reply = get("/api/cookies", "/api/cookies");
        let cookies: Vec<&str> = reply
            .headers
            .iter()
            .filter(|(n, _)| n == "set-cookie")
            .map(|(_, v)| v.as_str())
            .collect();
        assert_eq!(cookies, ["a=1", "b=2"]);
    }

    #[test]
    fn serves_several_requests_on_one_connection() {
        let input = format!(
            "{}{}{}",
            request("GET", "/api/hello", "/api/hello", ""),
            request("POST", "/api/hello", "/api/hello", "content-length: 2\r\n") + "hi",
            request("GET", "/blog/a/b", "/blog/[...slug]", ""),
        );
        let run = answer(&input);
        let statuses: Vec<u16> = run.replies.iter().map(|r| r.status).collect();
        assert_eq!(statuses, [200, 201, 200]);
        assert_eq!(run.replies[1].body, b"hi");
        assert_eq!(run.next, Some(Next::KeepAlive));
        assert!(run.replies.iter().all(|r| r.header("connection").is_none()));
    }

    #[test]
    fn reads_a_chunked_body() {
        let input = request(
            "POST",
            "/api/hello",
            "/api/hello",
            "transfer-encoding: chunked\r\n",
        ) + "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        let reply = one(&input);
        assert_eq!(reply.status, 201);
        assert_eq!(reply.text(), "hello world");
    }

    #[test]
    fn a_connection_close_request_closes_after_the_response() {
        let input = request("GET", "/api/hello", "/api/hello", "connection: close\r\n");
        let run = answer(&input);
        assert_eq!(run.replies[0].header("connection"), Some("close"));
        assert_eq!(run.next, Some(Next::Close));
        // HTTP/1.0 closes too.
        let input = format!(
            "GET /api/hello HTTP/1.0\r\n{TOKEN_HEADER}: {TOKEN}\r\n{MATCHED_PATH_HEADER}: \
             /api/hello\r\n\r\n"
        );
        assert_eq!(answer(&input).next, Some(Next::Close));
    }

    #[test]
    fn expect_continue_gets_an_interim_response_before_the_body_is_read() {
        let input = request(
            "POST",
            "/api/hello",
            "/api/hello",
            "expect: 100-continue\r\ncontent-length: 2\r\n",
        ) + "hi";
        let mut reader = Cursor::new(input.into_bytes());
        let mut out = Vec::new();
        exchange(&context(), &mut reader, &mut out).unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.starts_with("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\n"));
    }

    #[test]
    fn malformed_requests_get_400_and_close() {
        let cases = [
            "GET /api/hello\r\n\r\n".to_owned(),
            "GARBAGE\r\n\r\n".to_owned(),
            "GET /api/hello HTTP/1.1\r\nbroken header\r\n\r\n".to_owned(),
            request(
                "POST",
                "/api/hello",
                "/api/hello",
                "content-length: abc\r\n",
            ),
            request(
                "POST",
                "/api/hello",
                "/api/hello",
                "content-length: 2\r\ntransfer-encoding: chunked\r\n",
            ),
            request(
                "POST",
                "/api/hello",
                "/api/hello",
                "transfer-encoding: chunked\r\n",
            ) + "zz\r\nhello\r\n0\r\n\r\n",
        ];
        for input in cases {
            let run = answer(&input);
            assert_eq!(run.replies.len(), 1, "{input:?}");
            assert_eq!(run.replies[0].status, 400, "{input:?}");
            assert_eq!(run.replies[0].header("connection"), Some("close"));
            assert_eq!(run.next, Some(Next::Close));
        }
    }

    #[test]
    fn an_unsupported_transfer_coding_is_501() {
        let input = request(
            "POST",
            "/api/hello",
            "/api/hello",
            "transfer-encoding: gzip\r\n",
        );
        assert_eq!(one(&input).status, 501);
    }

    #[test]
    fn a_truncated_request_gets_no_response() {
        for input in [
            "GET /api/hello HTTP/1.1\r\nhost: x\r\n".to_owned(),
            request("POST", "/api/hello", "/api/hello", "content-length: 10\r\n") + "short",
        ] {
            let run = answer(&input);
            assert!(run.replies.is_empty(), "{input:?}");
            assert!(run.error.is_some(), "{input:?}");
        }
    }

    #[test]
    fn oversized_requests_are_refused_without_reading_them() {
        let mut ctx = context();
        ctx.limits = Limits {
            head: 256,
            body: 16,
        };
        let big_head = request(
            "GET",
            "/api/hello",
            "/api/hello",
            &format!("x: {}\r\n", "a".repeat(300)),
        );
        let run = answer_with(&ctx, big_head.as_bytes());
        assert_eq!(run.replies[0].status, 431);
        assert_eq!(run.next, Some(Next::Close));

        let big_length = request("POST", "/api/hello", "/api/hello", "content-length: 17\r\n");
        let run = answer_with(&ctx, big_length.as_bytes());
        assert_eq!(run.replies[0].status, 413);

        let chunked = request(
            "POST",
            "/api/hello",
            "/api/hello",
            "transfer-encoding: chunked\r\n",
        ) + "10\r\n0123456789abcdef\r\n1\r\nx\r\n0\r\n\r\n";
        let run = answer_with(&ctx, chunked.as_bytes());
        assert_eq!(run.replies[0].status, 413);

        let at_limit = request("POST", "/api/hello", "/api/hello", "content-length: 16\r\n")
            + "0123456789abcdef";
        let run = answer_with(&ctx, at_limit.as_bytes());
        assert_eq!(run.replies[0].status, 201);
    }

    #[test]
    fn a_handler_panic_is_logged_and_aborts_only_that_connection() {
        let ctx = context();
        // The panic aborts the connection without a response, and nothing after it is served.
        let input = format!(
            "{}{}",
            request("GET", "/api/panic", "/api/panic", ""),
            request("GET", "/api/hello", "/api/hello", "")
        );
        let run = answer_with(&ctx, input.as_bytes());
        assert!(run.replies.is_empty());
        assert_eq!(run.error.unwrap().kind(), io::ErrorKind::ConnectionAborted);
        // The worker is unaffected: the next connection is served normally.
        let after = answer_with(
            &ctx,
            request("GET", "/api/hello", "/api/hello", "").as_bytes(),
        );
        assert_eq!(after.replies[0].status, 200);
    }

    #[test]
    fn a_handler_returning_an_invalid_status_gets_500() {
        fn bad_status(_: &Request) -> Response {
            Response::new(42)
        }
        static BAD: &[Route] = &[Route {
            id: "/bad",
            pattern: "/bad",
            methods: &[("GET", bad_status)],
        }];
        let ctx = Context::new(TOKEN.to_owned(), BAD);
        let run = answer_with(&ctx, request("GET", "/bad", "/bad", "").as_bytes());
        assert_eq!(run.replies[0].status, 500);
    }

    #[test]
    fn constant_time_comparison_compares_every_byte() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(constant_time_eq(b"", b""));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"xbc"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(!constant_time_eq(b"ab", b"abc"));
    }

    #[test]
    fn connection_slots_are_capped_and_released() {
        let shared = Shared::default();
        assert!(shared.open_connection(2));
        assert!(shared.open_connection(2));
        assert!(!shared.open_connection(2));
        shared.close_connection();
        assert!(shared.open_connection(2));
    }

    #[test]
    fn shutdown_waits_for_in_flight_requests_and_refuses_new_ones() {
        let shared = Arc::new(Shared::default());
        assert!(shared.begin_request());
        shared.begin_shutdown();
        assert!(shared.is_shutting_down());
        assert!(!shared.begin_request());
        // A request is still in flight: waiting times out.
        assert!(!shared.wait_idle(Duration::from_millis(30)));
        let finishing = Arc::clone(&shared);
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            finishing.end_request();
        });
        assert!(shared.wait_idle(Duration::from_secs(5)));
        handle.join().unwrap();
        // Nothing in flight: waiting returns at once.
        assert!(shared.wait_idle(Duration::from_millis(1)));
    }
}
