//! The worker as a process: the ready line, authentication, routing, framing, limits,
//! panic isolation and shutdown, over real sockets, exactly as Next.js speaks to it.

mod common;

use std::{
    net::TcpStream,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use common::{TOKEN, Worker};

fn wait_until(limit: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if condition() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    condition()
}

#[test]
fn prints_the_ready_line_and_listens_on_loopback() {
    // Worker::start checks the exact bytes of the ready line and the token in it.
    let worker = Worker::start();
    assert_ne!(worker.port, 0);
    assert!(worker.addr().ip().is_loopback());
    assert_eq!(
        worker.call("GET", "/api/hello", "/api/hello", None).status,
        200
    );
}

#[test]
fn refuses_to_start_without_a_token() {
    let output = Command::new(common::example_binary())
        .env_remove("__NEXT_GO_TOKEN")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("must be started by Next.js"));

    let output = Command::new(common::example_binary())
        .env("__NEXT_GO_TOKEN", "")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!output.status.success());
}

#[test]
fn rejects_requests_without_the_token_or_a_known_route() {
    let worker = Worker::start();
    let send = |request: String| {
        let mut conn = worker.connect();
        conn.send(request.as_bytes());
        conn.read(false).expect("a response")
    };
    let no_token = "GET /api/hello HTTP/1.1\r\nx-matched-path: /api/hello\r\n\r\n".to_owned();
    assert_eq!(send(no_token).status, 403);
    let bad_token = "GET /api/hello HTTP/1.1\r\nx-next-internal-go-token: nope\r\nx-matched-path: \
                     /api/hello\r\n\r\n"
        .to_owned();
    assert_eq!(send(bad_token).status, 403);

    let no_route = format!("GET /api/hello HTTP/1.1\r\nx-next-internal-go-token: {TOKEN}\r\n\r\n");
    assert_eq!(send(no_route).status, 404);
    let two_routes = format!(
        "GET /api/hello HTTP/1.1\r\nx-next-internal-go-token: {TOKEN}\r\nx-matched-path: \
         /api/hello\r\nx-matched-path: /api/hello\r\n\r\n"
    );
    assert_eq!(send(two_routes).status, 404);
    let unknown = format!("{}\r\n", worker.head("GET", "/api/hello", "/api/other"));
    assert_eq!(send(unknown).status, 404);
    // The path never selects the route: a valid path with the wrong ID is 404.
    let wrong_id = format!("{}\r\n", worker.head("GET", "/api/hello", "/items/[slug]"));
    assert_eq!(send(wrong_id).status, 404);
}

#[test]
fn a_rejected_request_still_gets_its_response_while_its_body_is_unsent() {
    // The worker answers 403 from the head alone, without waiting for the 300 KB body. A
    // client that is still uploading must see the response, and its writes must keep
    // succeeding: the worker keeps reading the unwanted body instead of resetting the
    // connection, which could discard the response.
    let worker = Worker::start();
    let mut conn = worker.connect();
    let head = "POST /api/hello HTTP/1.1\r\nx-next-internal-go-token: nope\r\nx-matched-path: \
                /api/hello\r\ncontent-length: 300000\r\n\r\n";
    conn.send(head.as_bytes());
    let reply = conn
        .read(false)
        .expect("the 403 arrives before the body is sent");
    assert_eq!(reply.status, 403);
    assert_eq!(reply.header("connection"), Some("close"));
    for part in 0..5 {
        conn.try_send(&[b'x'; 60_000])
            .unwrap_or_else(|error| panic!("write {part} after the response failed: {error}"));
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(conn.is_closed());
}

#[test]
fn echoes_a_body_sent_with_content_length() {
    let worker = Worker::start();
    let reply = worker.call(
        "POST",
        "/api/hello",
        "/api/hello",
        Some(b"hello sized body"),
    );
    assert_eq!(reply.status, 201);
    assert_eq!(reply.body, b"hello sized body");
    // A body of several megabytes, sent in one request.
    let big: Vec<u8> = (0..5_000_000u32).map(|i| (i % 251) as u8).collect();
    let reply = worker.call("POST", "/api/hello", "/api/hello", Some(&big));
    assert_eq!(reply.status, 201);
    assert!(reply.body == big);
}

#[test]
fn echoes_a_body_sent_chunked_without_content_length() {
    let worker = Worker::start();
    let mut request = worker.head("POST", "/api/hello", "/api/hello");
    request.push_str("transfer-encoding: chunked\r\n\r\n");
    request.push_str("5\r\nhello\r\n");
    request.push_str("8;name=value\r\n, chunks\r\n");
    request.push_str("0\r\nx-trailer: ignored\r\n\r\n");
    let mut conn = worker.connect();
    conn.send(request.as_bytes());
    let reply = conn.read(false).unwrap();
    assert_eq!(reply.status, 201);
    assert_eq!(reply.text(), "hello, chunks");
    // The trailers were consumed: the same connection serves the next request.
    conn.send(format!("{}\r\n", worker.head("GET", "/api/hello", "/api/hello")).as_bytes());
    assert_eq!(conn.read(false).unwrap().status, 200);
}

#[test]
fn chunks_that_arrive_in_separate_packets_are_assembled() {
    let worker = Worker::start();
    let mut request = worker.head("POST", "/api/hello", "/api/hello");
    request.push_str("transfer-encoding: chunked\r\n\r\n");
    let mut conn = worker.connect();
    conn.send(request.as_bytes());
    for part in ["3\r\nabc\r", "\n3\r\ndef\r\n", "0\r\n", "\r\n"] {
        std::thread::sleep(Duration::from_millis(20));
        conn.send(part.as_bytes());
    }
    assert_eq!(conn.read(false).unwrap().text(), "abcdef");
}

#[test]
fn serves_two_requests_on_one_socket() {
    let worker = Worker::start();
    let mut conn = worker.connect();
    let get = format!("{}\r\n", worker.head("GET", "/api/hello?n=1", "/api/hello"));
    conn.send(get.as_bytes());
    let first = conn.read(false).unwrap();
    assert_eq!(first.status, 200);
    assert!(first.text().contains(r#""path":"/api/hello""#));
    // The same socket answers a second request: the connection was kept alive.
    conn.send(get.as_bytes());
    assert_eq!(conn.read(false).unwrap().status, 200);
    // Two requests sent back to back are answered in order.
    let mut both = get.clone().into_bytes();
    let mut post = worker.head("POST", "/api/hello", "/api/hello");
    post.push_str("content-length: 3\r\n\r\nabc");
    both.extend_from_slice(post.as_bytes());
    conn.send(&both);
    assert_eq!(conn.read(false).unwrap().status, 200);
    let second = conn.read(false).unwrap();
    assert_eq!((second.status, second.text().as_str()), (201, "abc"));
}

#[test]
fn closes_the_connection_when_the_client_asks() {
    let worker = Worker::start();
    let mut conn = worker.connect();
    let request = worker.head("GET", "/api/hello", "/api/hello") + "connection: close\r\n\r\n";
    conn.send(request.as_bytes());
    let reply = conn.read(false).unwrap();
    assert_eq!(reply.status, 200);
    assert_eq!(reply.header("connection"), Some("close"));
    assert!(conn.is_closed());
}

#[test]
fn malformed_requests_get_400_and_the_connection_closes() {
    let worker = Worker::start();
    let valid_head = worker.head("POST", "/api/hello", "/api/hello");
    let cases = [
        "GET\r\n\r\n".to_owned(),
        "GET /api/hello HTTP/9.9\r\n\r\n".to_owned(),
        "GET /api/hello HTTP/1.1\r\nnot a header\r\n\r\n".to_owned(),
        format!("{valid_head}content-length: twelve\r\n\r\n"),
        format!("{valid_head}content-length: 2\r\ntransfer-encoding: chunked\r\n\r\n"),
        format!("{valid_head}transfer-encoding: chunked\r\n\r\nxyz\r\nhello\r\n0\r\n\r\n"),
        format!("{valid_head}transfer-encoding: chunked\r\n\r\n5\r\nhelloXX0\r\n\r\n"),
    ];
    for request in cases {
        let mut conn = worker.connect();
        conn.send(request.as_bytes());
        let reply = conn
            .read(false)
            .unwrap_or_else(|| panic!("no response to {request:?}"));
        assert_eq!(reply.status, 400, "{request:?}");
        assert!(conn.is_closed(), "{request:?}");
    }
    // The worker is unaffected.
    assert_eq!(
        worker.call("GET", "/api/hello", "/api/hello", None).status,
        200
    );
}

#[test]
fn refuses_oversized_heads_and_bodies() {
    let worker = Worker::start();
    // 70 KiB of headers is over the 64 KiB limit.
    let mut conn = worker.connect();
    let request = format!(
        "{}x-big: {}\r\n\r\n",
        worker.head("GET", "/api/hello", "/api/hello"),
        "a".repeat(70 * 1024)
    );
    conn.send(request.as_bytes());
    assert_eq!(conn.read(false).unwrap().status, 431);
    assert!(conn.is_closed());

    // A declared body over the 32 MiB limit is refused before any of it is sent.
    let mut conn = worker.connect();
    let request = worker.head("POST", "/api/hello", "/api/hello")
        + &format!("content-length: {}\r\n\r\n", 33 * 1024 * 1024);
    conn.send(request.as_bytes());
    assert_eq!(conn.read(false).unwrap().status, 413);
    assert!(conn.is_closed());
}

#[test]
fn route_parameters_match_the_documented_table() {
    let worker = Worker::start();
    let json = |path: &str, matched: &str| worker.call("GET", path, matched, None).text();
    assert_eq!(
        json("/items/a", "/items/[slug]"),
        r#"{"param":"a","values":["a"],"present":true}"#
    );
    assert_eq!(
        json("/blog/a/b", "/blog/[...slug]"),
        r#"{"param":"a/b","values":["a","b"],"present":true}"#
    );
    assert_eq!(
        json("/blog/a%2Fb/c", "/blog/[...slug]"),
        r#"{"param":"a/b/c","values":["a/b","c"],"present":true}"#
    );
    assert_eq!(
        json("/docs", "/docs/[[...slug]]"),
        r#"{"param":null,"values":[],"present":false}"#
    );
    assert_eq!(
        json("/docs/x/y?z=1", "/docs/[[...slug]]"),
        r#"{"param":"x/y","values":["x","y"],"present":true}"#
    );
    // The pattern includes the basePath, the matched ID does not.
    assert_eq!(
        json("/base/users/7", "/users/[id]"),
        r#"{"param":"7","values":["7"],"present":true}"#
    );
    // Mismatches.
    assert_eq!(
        worker.call("GET", "/items", "/items/[slug]", None).status,
        404
    );
    assert_eq!(
        worker.call("GET", "/blog", "/blog/[...slug]", None).status,
        404
    );
    assert_eq!(
        worker
            .call("GET", "/items/%zz", "/items/[slug]", None)
            .status,
        400
    );
}

#[test]
fn applies_the_method_rules() {
    let worker = Worker::start();
    let route = "/api/hello";

    let get = worker.call("GET", route, route, None);
    assert_eq!(get.status, 200);
    let length = get.header("content-length").unwrap().to_owned();

    // HEAD runs the GET handler, reports the GET length, and sends no body.
    let mut conn = worker.connect();
    conn.send(format!("{}\r\n", worker.head("HEAD", route, route)).as_bytes());
    let head = conn.read(true).unwrap();
    assert_eq!(head.status, 200);
    assert!(head.body.is_empty());
    // The handler saw the method HEAD, so its body differs by a few bytes from GET's.
    let head_length: usize = head.header("content-length").unwrap().parse().unwrap();
    assert_eq!(head_length, length.parse::<usize>().unwrap() + 1);
    // Nothing stray follows the headers: the same connection answers the next request.
    conn.send(format!("{}\r\n", worker.head("GET", route, route)).as_bytes());
    assert_eq!(conn.read(false).unwrap().status, 200);

    let options = worker.call("OPTIONS", route, route, None);
    assert_eq!(options.status, 204);
    assert_eq!(options.header("allow"), Some("GET, HEAD, OPTIONS, POST"));
    assert!(options.body.is_empty());

    for method in ["PUT", "DELETE", "PATCH"] {
        let reply = worker.call(method, route, route, None);
        assert_eq!(reply.status, 405, "{method}");
        assert!(reply.body.is_empty());
    }

    // A route without GET has no HEAD fallback, and its OPTIONS answer leaves HEAD out.
    assert_eq!(
        worker
            .call("HEAD", "/api/submit", "/api/submit", None)
            .status,
        405
    );
    let options = worker.call("OPTIONS", "/api/submit", "/api/submit", None);
    assert_eq!(options.header("allow"), Some("OPTIONS, POST"));
}

#[test]
fn handlers_do_not_see_the_private_headers_and_repeated_fields_survive() {
    let worker = Worker::start();
    let mut conn = worker.connect();
    let request = worker.head("GET", "/api/headers", "/api/headers") + "X-Test: seen\r\n\r\n";
    conn.send(request.as_bytes());
    let reply = conn.read(false).unwrap();
    assert_eq!(reply.status, 200);
    let body = reply.text();
    assert!(body.contains(r#""test":"seen""#), "{body}");
    assert!(body.contains(r#""host""#), "{body}");
    assert!(!body.contains("x-next-internal-go-token"), "{body}");
    assert!(!body.contains("x-matched-path"), "{body}");

    let cookies = worker.call("GET", "/api/cookies", "/api/cookies", None);
    let values: Vec<&str> = cookies
        .headers
        .iter()
        .filter(|(name, _)| name == "set-cookie")
        .map(|(_, value)| value.as_str())
        .collect();
    assert_eq!(values, ["theme=dark; Path=/; HttpOnly", "lang=ja; Path=/"]);
}

#[test]
fn query_values_reach_the_handler_decoded() {
    let worker = Worker::start();
    let reply = worker.call(
        "GET",
        "/api/query?query=hello+world&tag=go&tag=%E3%81%82&tag=a%26b",
        "/api/query",
        None,
    );
    assert_eq!(
        reply.text(),
        r#"{"query":"hello world","tags":["go","あ","a&b"]}"#
    );
}

#[test]
fn a_handler_panic_aborts_only_its_connection() {
    let worker = Worker::start();
    // A connection that was served before the panic keeps working after it.
    let mut survivor = worker.connect();
    let hello = format!("{}\r\n", worker.head("GET", "/api/hello", "/api/hello"));
    survivor.send(hello.as_bytes());
    assert_eq!(survivor.read(false).unwrap().status, 200);

    let mut doomed = worker.connect();
    doomed.send(format!("{}\r\n", worker.head("GET", "/api/panic", "/api/panic")).as_bytes());
    assert!(
        doomed.read(false).is_none(),
        "the panicking connection gets no response"
    );
    assert!(doomed.is_closed());
    assert!(
        wait_until(Duration::from_secs(5), || worker
            .stderr()
            .contains("native route panic: this handler always panics")),
        "stderr: {}",
        worker.stderr()
    );

    survivor.send(hello.as_bytes());
    assert_eq!(survivor.read(false).unwrap().status, 200);
    // Panicking again does not wear the worker down.
    for _ in 0..5 {
        let mut conn = worker.connect();
        conn.send(format!("{}\r\n", worker.head("GET", "/api/panic", "/api/panic")).as_bytes());
        assert!(conn.read(false).is_none());
    }
    assert_eq!(
        worker.call("GET", "/api/hello", "/api/hello", None).status,
        200
    );
}

#[test]
fn exits_with_zero_when_stdin_reaches_eof() {
    let worker = Worker::start();
    assert_eq!(
        worker.call("GET", "/api/hello", "/api/hello", None).status,
        200
    );
    // An idle keep-alive connection does not hold the worker open.
    let mut idle = worker.connect();
    idle.send(format!("{}\r\n", worker.head("GET", "/api/hello", "/api/hello")).as_bytes());
    assert_eq!(idle.read(false).unwrap().status, 200);
    let (status, took) = worker.stop();
    assert_eq!(status.code(), Some(0));
    assert!(took < Duration::from_secs(3), "took {took:?}");
}

#[test]
fn lets_an_in_flight_request_finish_then_exits() {
    let mut worker = Worker::start();
    let mut conn = worker.connect();
    // /api/slow takes 1.5 s, far longer than the waits below even on a busy machine.
    conn.send(format!("{}\r\n", worker.head("GET", "/api/slow", "/api/slow")).as_bytes());
    std::thread::sleep(Duration::from_millis(100));
    worker.close_stdin();

    // The worker stops listening while the request is still running...
    let addr = worker.addr();
    assert!(
        wait_until(Duration::from_millis(1000), || TcpStream::connect(addr)
            .is_err()),
        "still accepting connections during shutdown"
    );
    assert!(
        worker.wait_for_exit(Duration::from_millis(1)).is_none(),
        "exited with a request in flight"
    );

    // ...the response still arrives, announced as the last one on its connection...
    let reply = conn.read(false).expect("the in-flight response");
    assert_eq!((reply.status, reply.text().as_str()), (200, "slow done"));
    assert_eq!(reply.header("connection"), Some("close"));

    // ...and then the worker exits cleanly.
    let status = worker
        .wait_for_exit(Duration::from_secs(5))
        .expect("exit after draining");
    assert_eq!(status.code(), Some(0));
}
