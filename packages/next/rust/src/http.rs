//! A small HTTP/1.1 server codec: read a request head and body, write a response.
//!
//! The only client is Node on the loopback interface, so this is deliberately strict.
//! Anything it does not understand is rejected instead of guessed at, because guessing
//! is how request-smuggling bugs start.

use std::io::{self, BufRead, Read, Write};

/// The most bytes of request line and header fields accepted.
pub(crate) const MAX_HEAD_BYTES: usize = 64 * 1024;
/// The most request body bytes accepted.
pub(crate) const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
/// The longest chunk-size line accepted.
const MAX_CHUNK_LINE_BYTES: usize = 1024;
/// The most bytes of chunked trailers accepted, which are read and discarded.
const MAX_TRAILER_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Copy)]
pub(crate) struct Limits {
    pub(crate) head: usize,
    pub(crate) body: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            head: MAX_HEAD_BYTES,
            body: MAX_BODY_BYTES,
        }
    }
}

#[derive(Debug)]
pub(crate) enum Error {
    /// The connection failed or the peer went away. Nothing can be sent.
    Io(io::Error),
    /// The request is malformed. Answered with 400.
    BadRequest(&'static str),
    /// The request line and headers are over the limit. Answered with 431.
    HeadTooLarge,
    /// The body is over the limit. Answered with 413.
    BodyTooLarge,
    /// A transfer coding other than `chunked`. Answered with 501.
    NotImplemented,
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Error::Io(error)
    }
}

impl Error {
    /// The status and message for errors that can be answered.
    pub(crate) fn response(&self) -> Option<(u16, String)> {
        match self {
            Error::Io(_) => None,
            Error::BadRequest(reason) => Some((400, format!("Bad Request: {reason}"))),
            Error::HeadTooLarge => Some((431, "Request Header Fields Too Large".to_owned())),
            Error::BodyTooLarge => Some((413, "Content Too Large".to_owned())),
            Error::NotImplemented => Some((501, "Not Implemented".to_owned())),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BodyKind {
    None,
    Length(usize),
    Chunked,
}

/// A parsed request line and header block.
#[derive(Debug)]
pub(crate) struct Head {
    pub(crate) method: String,
    /// The origin-form request target: a path starting with `/`, and an optional query.
    pub(crate) target: String,
    /// Header fields in order received, with lowercase names.
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) http10: bool,
    pub(crate) body: BodyKind,
}

impl Head {
    pub(crate) fn values<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.headers
            .iter()
            .filter(move |(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    /// The value of `name` when exactly one such header was sent.
    pub(crate) fn single<'a>(&'a self, name: &'a str) -> Option<&'a str> {
        let mut values = self.values(name);
        match (values.next(), values.next()) {
            (Some(value), None) => Some(value),
            _ => None,
        }
    }

    /// Whether the connection must close after the response. HTTP/1.0 always closes.
    pub(crate) fn wants_close(&self) -> bool {
        self.http10
            || self.values("connection").any(|value| {
                value
                    .split(',')
                    .any(|t| t.trim().eq_ignore_ascii_case("close"))
            })
    }

    pub(crate) fn expects_continue(&self) -> bool {
        self.values("expect")
            .any(|value| value.eq_ignore_ascii_case("100-continue"))
    }
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte)
}

/// Reads one CRLF-terminated line into `buf` (without the CRLF), spending `budget` bytes.
fn read_line<R: BufRead>(r: &mut R, buf: &mut Vec<u8>, budget: &mut usize) -> Result<(), Error> {
    buf.clear();
    let read = r.by_ref().take(*budget as u64 + 1).read_until(b'\n', buf)?;
    if read > *budget {
        return Err(Error::HeadTooLarge);
    }
    *budget -= read;
    if buf.last() != Some(&b'\n') {
        return Err(Error::Io(io::ErrorKind::UnexpectedEof.into()));
    }
    buf.pop();
    if buf.last() != Some(&b'\r') {
        return Err(Error::BadRequest("line does not end with CRLF"));
    }
    buf.pop();
    Ok(())
}

fn trim_whitespace(mut bytes: &[u8]) -> &[u8] {
    while let [b' ' | b'\t', rest @ ..] = bytes {
        bytes = rest;
    }
    while let [rest @ .., b' ' | b'\t'] = bytes {
        bytes = rest;
    }
    bytes
}

fn parse_content_length(value: &str, max_body: usize) -> Result<usize, Error> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::BadRequest("invalid content-length"));
    }
    match value.parse::<u64>() {
        Ok(length) if length <= max_body as u64 => Ok(length as usize),
        // Digits that fit no integer are still just a very large body.
        _ => Err(Error::BodyTooLarge),
    }
}

/// Reads the request line and headers. The caller has already seen at least one byte.
pub(crate) fn read_head<R: BufRead>(r: &mut R, limits: &Limits) -> Result<Head, Error> {
    let mut budget = limits.head;
    let mut line = Vec::new();

    read_line(r, &mut line, &mut budget)?;
    let request_line =
        std::str::from_utf8(&line).map_err(|_| Error::BadRequest("request line is not UTF-8"))?;
    let mut parts = request_line.split(' ');
    let (method, target, version) = match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(method), Some(target), Some(version), None) => (method, target, version),
        _ => return Err(Error::BadRequest("malformed request line")),
    };
    if method.is_empty() || !method.bytes().all(is_token_byte) {
        return Err(Error::BadRequest("invalid method"));
    }
    if !target.starts_with('/') || target.bytes().any(|b| b <= b' ' || b == 0x7f) {
        return Err(Error::BadRequest("invalid request target"));
    }
    let http10 = match version {
        "HTTP/1.1" => false,
        "HTTP/1.0" => true,
        _ => return Err(Error::BadRequest("unsupported HTTP version")),
    };
    let (method, target) = (method.to_owned(), target.to_owned());

    let mut headers = Vec::new();
    loop {
        read_line(r, &mut line, &mut budget)?;
        if line.is_empty() {
            break;
        }
        if line[0] == b' ' || line[0] == b'\t' {
            return Err(Error::BadRequest("obsolete line folding"));
        }
        let colon = line
            .iter()
            .position(|&b| b == b':')
            .ok_or(Error::BadRequest("header without a colon"))?;
        let name = &line[..colon];
        if name.is_empty() || !name.iter().copied().all(is_token_byte) {
            return Err(Error::BadRequest("invalid header name"));
        }
        let value = trim_whitespace(&line[colon + 1..]);
        if value.iter().any(|&b| (b < b' ' && b != b'\t') || b == 0x7f) {
            return Err(Error::BadRequest("invalid header value"));
        }
        headers.push((
            String::from_utf8_lossy(name).to_ascii_lowercase(),
            String::from_utf8_lossy(value).into_owned(),
        ));
    }

    let mut length: Option<usize> = None;
    let mut chunked = false;
    for (name, value) in &headers {
        match name.as_str() {
            "content-length" => {
                let parsed = parse_content_length(value, limits.body)?;
                if length.is_some_and(|previous| previous != parsed) {
                    return Err(Error::BadRequest("conflicting content-length"));
                }
                length = Some(parsed);
            }
            "transfer-encoding" => {
                if chunked || !value.eq_ignore_ascii_case("chunked") {
                    return Err(Error::NotImplemented);
                }
                chunked = true;
            }
            _ => {}
        }
    }
    let body = match (chunked, length) {
        (true, Some(_)) => {
            return Err(Error::BadRequest(
                "both content-length and transfer-encoding",
            ));
        }
        (true, None) => BodyKind::Chunked,
        (false, Some(0) | None) => BodyKind::None,
        (false, Some(length)) => BodyKind::Length(length),
    };
    Ok(Head {
        method,
        target,
        headers,
        http10,
        body,
    })
}

fn read_exactly<R: BufRead>(r: &mut R, length: usize, out: &mut Vec<u8>) -> Result<(), Error> {
    // Grow as bytes arrive: a declared length must not reserve memory the peer never sends.
    let start = out.len();
    r.by_ref().take(length as u64).read_to_end(out)?;
    if out.len() - start != length {
        return Err(Error::Io(io::ErrorKind::UnexpectedEof.into()));
    }
    Ok(())
}

/// A line of a chunked body is malformed, not "a head that is too large".
fn chunk_line_error(error: Error) -> Error {
    match error {
        Error::HeadTooLarge => Error::BadRequest("chunk line too long"),
        other => other,
    }
}

fn parse_chunk_size(line: &[u8]) -> Result<u64, Error> {
    let digits = match line.iter().position(|&b| b == b';') {
        Some(end) => &line[..end],
        None => line,
    };
    if digits.is_empty() || digits.len() > 16 || !digits.iter().all(u8::is_ascii_hexdigit) {
        return Err(Error::BadRequest("invalid chunk size"));
    }
    let text = std::str::from_utf8(digits).map_err(|_| Error::BadRequest("invalid chunk size"))?;
    u64::from_str_radix(text, 16).map_err(|_| Error::BadRequest("invalid chunk size"))
}

/// Reads the request body described by the head.
pub(crate) fn read_body<R: BufRead>(
    r: &mut R,
    kind: BodyKind,
    max_body: usize,
) -> Result<Vec<u8>, Error> {
    let mut body = Vec::new();
    match kind {
        BodyKind::None => {}
        BodyKind::Length(length) => read_exactly(r, length, &mut body)?,
        BodyKind::Chunked => {
            let mut line = Vec::new();
            loop {
                let mut budget = MAX_CHUNK_LINE_BYTES;
                read_line(r, &mut line, &mut budget).map_err(chunk_line_error)?;
                let size = parse_chunk_size(&line)?;
                if size == 0 {
                    let mut budget = MAX_TRAILER_BYTES;
                    loop {
                        read_line(r, &mut line, &mut budget).map_err(chunk_line_error)?;
                        if line.is_empty() {
                            return Ok(body);
                        }
                    }
                }
                if size > (max_body - body.len()) as u64 {
                    return Err(Error::BodyTooLarge);
                }
                read_exactly(r, size as usize, &mut body)?;
                let mut crlf = [0u8; 2];
                r.read_exact(&mut crlf)?;
                if &crlf != b"\r\n" {
                    return Err(Error::BadRequest("chunk data is not followed by CRLF"));
                }
            }
        }
    }
    Ok(body)
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        203 => "Non-Authoritative Information",
        204 => "No Content",
        205 => "Reset Content",
        206 => "Partial Content",
        300 => "Multiple Choices",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        402 => "Payment Required",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        406 => "Not Acceptable",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        411 => "Length Required",
        412 => "Precondition Failed",
        413 => "Content Too Large",
        414 => "URI Too Long",
        415 => "Unsupported Media Type",
        416 => "Range Not Satisfiable",
        417 => "Expectation Failed",
        418 => "I'm a teapot",
        422 => "Unprocessable Content",
        423 => "Locked",
        425 => "Too Early",
        426 => "Upgrade Required",
        428 => "Precondition Required",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        451 => "Unavailable For Legal Reasons",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        505 => "HTTP Version Not Supported",
        _ => "",
    }
}

/// How a response is framed.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Framing {
    /// A `HEAD` response: the headers are sent, the body is not.
    pub(crate) head_only: bool,
    /// Send `connection: close`.
    pub(crate) close: bool,
}

/// Writes one response. The SDK owns the framing headers: handler-supplied
/// `content-length` (except on `HEAD`), `transfer-encoding`, `connection` and
/// `keep-alive` are dropped, and header names and values are sanitized so a handler
/// cannot split the response.
pub(crate) fn write_response<W: Write>(
    w: &mut W,
    status: u16,
    headers: &[(String, String)],
    body: &[u8],
    framing: Framing,
) -> io::Result<()> {
    if !(200..=599).contains(&status) {
        eprintln!("native route: invalid response status {status}, sending 500");
        return write_response(w, 500, &[], &[], framing);
    }
    // 204 and 304 never carry a body, so they carry no length either.
    let bodyless_status = status == 204 || status == 304;
    let mut head_length = None;
    let mut out = Vec::with_capacity(256 + body.len().min(16 * 1024));
    out.extend_from_slice(format!("HTTP/1.1 {status} {}\r\n", reason_phrase(status)).as_bytes());
    for (name, value) in headers {
        if name.is_empty() || !name.bytes().all(is_token_byte) {
            eprintln!("native route: dropped response header with invalid name {name:?}");
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if lower == "content-length" && framing.head_only {
            if let Ok(length) = value.trim().parse::<u64>() {
                head_length = Some(length);
            }
            continue;
        }
        if matches!(
            lower.as_str(),
            "content-length" | "transfer-encoding" | "connection" | "keep-alive"
        ) {
            continue;
        }
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend(value.bytes().map(|b| {
            if (b < b' ' && b != b'\t') || b == 0x7f {
                b' '
            } else {
                b
            }
        }));
        out.extend_from_slice(b"\r\n");
    }
    if !bodyless_status {
        let length = head_length.unwrap_or(body.len() as u64);
        out.extend_from_slice(format!("content-length: {length}\r\n").as_bytes());
    }
    if framing.close {
        out.extend_from_slice(b"connection: close\r\n");
    }
    out.extend_from_slice(b"\r\n");
    let send_body = !framing.head_only && !bodyless_status;
    if send_body && body.len() <= 16 * 1024 {
        out.extend_from_slice(body);
        w.write_all(&out)?;
    } else {
        w.write_all(&out)?;
        if send_body {
            w.write_all(body)?;
        }
    }
    w.flush()
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    fn head(raw: &str) -> Result<Head, Error> {
        read_head(
            &mut Cursor::new(raw.as_bytes().to_vec()),
            &Limits::default(),
        )
    }

    fn bad(raw: &str) -> bool {
        matches!(head(raw), Err(Error::BadRequest(_)))
    }

    #[test]
    fn parses_a_request_head() {
        let h = head(
            "GET /api/hello?x=1 HTTP/1.1\r\nHost: a\r\nX-Test:  padded value \t\r\nSet-Cookie: \
             a=1\r\nset-cookie: b=2\r\n\r\n",
        )
        .unwrap();
        assert_eq!(h.method, "GET");
        assert_eq!(h.target, "/api/hello?x=1");
        assert!(!h.http10);
        assert_eq!(h.body, BodyKind::None);
        assert_eq!(h.values("x-test").collect::<Vec<_>>(), ["padded value"]);
        // Names are lowercased and repeated fields stay separate.
        assert_eq!(h.values("set-cookie").collect::<Vec<_>>(), ["a=1", "b=2"]);
    }

    #[test]
    fn content_length_selects_a_sized_body() {
        let h = head("POST / HTTP/1.1\r\ncontent-length: 5\r\n\r\n").unwrap();
        assert_eq!(h.body, BodyKind::Length(5));
        let h = head("POST / HTTP/1.1\r\nContent-Length: 0\r\n\r\n").unwrap();
        assert_eq!(h.body, BodyKind::None);
        // Repeated identical values are one value.
        let h = head("POST / HTTP/1.1\r\ncontent-length: 3\r\ncontent-length: 3\r\n\r\n").unwrap();
        assert_eq!(h.body, BodyKind::Length(3));
    }

    #[test]
    fn chunked_selects_a_chunked_body() {
        let h = head("POST / HTTP/1.1\r\nTransfer-Encoding: Chunked\r\n\r\n").unwrap();
        assert_eq!(h.body, BodyKind::Chunked);
    }

    #[test]
    fn malformed_heads_are_bad_requests() {
        assert!(bad("GET /\r\n\r\n"));
        assert!(bad("GET / HTTP/1.1 extra\r\n\r\n"));
        assert!(bad("GET  / HTTP/1.1\r\n\r\n"));
        assert!(bad("GET / HTTP/2.0\r\n\r\n"));
        assert!(bad("GET / SMTP/1.1\r\n\r\n"));
        assert!(bad("GE T / HTTP/1.1\r\n\r\n"));
        assert!(bad(" / HTTP/1.1\r\n\r\n"));
        assert!(bad("GET http://example.com/ HTTP/1.1\r\n\r\n"));
        assert!(bad("GET * HTTP/1.1\r\n\r\n"));
        assert!(bad("GET /a\x01b HTTP/1.1\r\n\r\n"));
        // Bare LF line endings.
        assert!(bad("GET / HTTP/1.1\nhost: a\n\n"));
        assert!(bad("GET / HTTP/1.1\r\nhost: a\n\r\n"));
        // Header problems.
        assert!(bad("GET / HTTP/1.1\r\nno colon here\r\n\r\n"));
        assert!(bad("GET / HTTP/1.1\r\nhost : a\r\n\r\n"));
        assert!(bad("GET / HTTP/1.1\r\n: value\r\n\r\n"));
        assert!(bad("GET / HTTP/1.1\r\nhost: a\r\n folded\r\n\r\n"));
        assert!(bad("GET / HTTP/1.1\r\nx: a\x00b\r\n\r\n"));
    }

    #[test]
    fn a_request_line_that_is_not_utf8_is_a_bad_request() {
        let raw = b"GET /\xff HTTP/1.1\r\n\r\n".to_vec();
        let result = read_head(&mut Cursor::new(raw), &Limits::default());
        assert!(matches!(result, Err(Error::BadRequest(_))));
    }

    #[test]
    fn ambiguous_body_framing_is_rejected() {
        assert!(bad(
            "POST / HTTP/1.1\r\ncontent-length: 3\r\ncontent-length: 4\r\n\r\n"
        ));
        assert!(bad("POST / HTTP/1.1\r\ncontent-length: abc\r\n\r\n"));
        assert!(bad("POST / HTTP/1.1\r\ncontent-length: -1\r\n\r\n"));
        assert!(bad("POST / HTTP/1.1\r\ncontent-length: +1\r\n\r\n"));
        assert!(bad("POST / HTTP/1.1\r\ncontent-length: \r\n\r\n"));
        assert!(bad(
            "POST / HTTP/1.1\r\ncontent-length: 3\r\ntransfer-encoding: chunked\r\n\r\n"
        ));
    }

    #[test]
    fn unknown_transfer_codings_are_not_implemented() {
        for value in ["gzip", "gzip, chunked", "identity"] {
            let result = head(&format!(
                "POST / HTTP/1.1\r\ntransfer-encoding: {value}\r\n\r\n"
            ));
            assert!(matches!(result, Err(Error::NotImplemented)), "{value}");
        }
        let twice = head(
            "POST / HTTP/1.1\r\ntransfer-encoding: chunked\r\ntransfer-encoding: chunked\r\n\r\n",
        );
        assert!(matches!(twice, Err(Error::NotImplemented)));
    }

    #[test]
    fn head_size_limit_applies() {
        let limits = Limits {
            head: 64,
            body: 1024,
        };
        let big = format!("GET / HTTP/1.1\r\nx: {}\r\n\r\n", "a".repeat(100));
        let result = read_head(&mut Cursor::new(big.into_bytes()), &limits);
        assert!(matches!(result, Err(Error::HeadTooLarge)));
        // Exactly at the limit is accepted.
        let fits = "GET / HTTP/1.1\r\nx: 1\r\n\r\n".to_owned();
        assert!(fits.len() <= 64);
        assert!(read_head(&mut Cursor::new(fits.into_bytes()), &limits).is_ok());
    }

    #[test]
    fn declared_body_size_limit_applies_before_reading_any_body() {
        let limits = Limits {
            head: 1024,
            body: 10,
        };
        let raw = b"POST / HTTP/1.1\r\ncontent-length: 11\r\n\r\n".to_vec();
        assert!(matches!(
            read_head(&mut Cursor::new(raw), &limits),
            Err(Error::BodyTooLarge)
        ));
        let raw = b"POST / HTTP/1.1\r\ncontent-length: 99999999999999999999999\r\n\r\n".to_vec();
        assert!(matches!(
            read_head(&mut Cursor::new(raw), &limits),
            Err(Error::BodyTooLarge)
        ));
        let raw = b"POST / HTTP/1.1\r\ncontent-length: 10\r\n\r\n".to_vec();
        assert!(read_head(&mut Cursor::new(raw), &limits).is_ok());
    }

    fn body(kind: BodyKind, raw: &[u8], max: usize) -> Result<Vec<u8>, Error> {
        read_body(&mut Cursor::new(raw.to_vec()), kind, max)
    }

    #[test]
    fn reads_a_sized_body_and_leaves_the_next_request_unread() {
        let mut r = Cursor::new(b"hello".to_vec());
        r.get_mut().extend_from_slice(b"GET / HTTP/1.1\r\n");
        let got = read_body(&mut r, BodyKind::Length(5), 100).unwrap();
        assert_eq!(got, b"hello");
        let mut rest = Vec::new();
        r.read_to_end(&mut rest).unwrap();
        assert_eq!(rest, b"GET / HTTP/1.1\r\n");
    }

    #[test]
    fn a_short_sized_body_is_an_io_error() {
        assert!(matches!(
            body(BodyKind::Length(10), b"short", 100),
            Err(Error::Io(_))
        ));
    }

    #[test]
    fn reads_a_chunked_body() {
        let raw = b"5\r\nhello\r\n7;ext=1\r\n, world\r\n0\r\n\r\n";
        assert_eq!(body(BodyKind::Chunked, raw, 100).unwrap(), b"hello, world");
        // Upper-case hex and an empty body.
        assert_eq!(
            body(BodyKind::Chunked, b"A\r\n0123456789\r\n0\r\n\r\n", 100).unwrap(),
            b"0123456789"
        );
        assert_eq!(body(BodyKind::Chunked, b"0\r\n\r\n", 100).unwrap(), b"");
    }

    #[test]
    fn chunked_trailers_are_read_and_discarded() {
        let mut r = Cursor::new(b"3\r\nabc\r\n0\r\nx-trailer: 1\r\n\r\nNEXT".to_vec());
        assert_eq!(read_body(&mut r, BodyKind::Chunked, 100).unwrap(), b"abc");
        let mut rest = Vec::new();
        r.read_to_end(&mut rest).unwrap();
        assert_eq!(rest, b"NEXT");
    }

    #[test]
    fn malformed_chunked_bodies_are_bad_requests() {
        let cases: [&[u8]; 6] = [
            b"zz\r\nhello\r\n0\r\n\r\n",
            b"\r\nhello\r\n0\r\n\r\n",
            b"5\r\nhelloXX0\r\n\r\n",
            b"5\nhello\r\n0\r\n\r\n",
            b"-5\r\nhello\r\n0\r\n\r\n",
            b"11111111111111111\r\nx",
        ];
        for raw in cases {
            assert!(
                matches!(body(BodyKind::Chunked, raw, 100), Err(Error::BadRequest(_))),
                "{:?}",
                String::from_utf8_lossy(raw)
            );
        }
    }

    #[test]
    fn a_truncated_chunked_body_is_an_io_error() {
        assert!(matches!(
            body(BodyKind::Chunked, b"5\r\nhel", 100),
            Err(Error::Io(_))
        ));
        assert!(matches!(
            body(BodyKind::Chunked, b"5\r\nhello\r\n", 100),
            Err(Error::Io(_))
        ));
    }

    #[test]
    fn chunked_body_size_limit_applies_across_chunks() {
        let raw = b"5\r\nhello\r\n5\r\nworld\r\n0\r\n\r\n";
        assert!(matches!(
            body(BodyKind::Chunked, raw, 9),
            Err(Error::BodyTooLarge)
        ));
        assert_eq!(body(BodyKind::Chunked, raw, 10).unwrap(), b"helloworld");
        // A chunk that announces more than the limit is refused without reading it.
        assert!(matches!(
            body(BodyKind::Chunked, b"FFFFFFFF\r\n", 100),
            Err(Error::BodyTooLarge)
        ));
    }

    fn written(status: u16, headers: &[(&str, &str)], body: &[u8], framing: Framing) -> String {
        let headers: Vec<(String, String)> = headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let mut out = Vec::new();
        write_response(&mut out, status, &headers, body, framing).unwrap();
        String::from_utf8(out).unwrap()
    }

    const KEEP: Framing = Framing {
        head_only: false,
        close: false,
    };

    #[test]
    fn writes_status_headers_length_and_body() {
        let out = written(201, &[("content-type", "text/plain")], b"hi", KEEP);
        assert_eq!(
            out,
            "HTTP/1.1 201 Created\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nhi"
        );
    }

    #[test]
    fn repeated_headers_stay_separate_fields() {
        let out = written(
            200,
            &[("set-cookie", "a=1"), ("Set-Cookie", "b=2")],
            b"",
            KEEP,
        );
        assert!(out.contains("set-cookie: a=1\r\nSet-Cookie: b=2\r\n"));
    }

    #[test]
    fn head_responses_have_a_length_and_no_body() {
        let framing = Framing {
            head_only: true,
            close: false,
        };
        let out = written(200, &[], b"hello", framing);
        assert!(out.contains("content-length: 5\r\n"));
        assert!(out.ends_with("\r\n\r\n"));
        // A handler can state the length of the body a GET would send.
        let out = written(200, &[("Content-Length", "42")], b"", framing);
        assert!(out.contains("content-length: 42\r\n"));
        assert_eq!(out.matches("ontent-").count(), 1);
    }

    #[test]
    fn statuses_without_a_body_carry_no_length_and_no_body() {
        for status in [204, 304] {
            let out = written(status, &[], b"ignored", KEEP);
            assert!(!out.contains("content-length"), "{status}");
            assert!(out.ends_with("\r\n\r\n"), "{status}");
        }
        assert!(written(205, &[], b"", KEEP).contains("content-length: 0\r\n"));
    }

    #[test]
    fn the_sdk_owns_framing_headers() {
        let out = written(
            200,
            &[
                ("Content-Length", "999"),
                ("Transfer-Encoding", "chunked"),
                ("Connection", "keep-alive"),
                ("Keep-Alive", "timeout=5"),
            ],
            b"ab",
            KEEP,
        );
        assert_eq!(out, "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nab");
        let out = written(
            200,
            &[],
            b"",
            Framing {
                head_only: false,
                close: true,
            },
        );
        assert!(out.contains("connection: close\r\n"));
    }

    #[test]
    fn handlers_cannot_split_the_response() {
        let out = written(
            200,
            &[
                ("x-a", "one\r\nx-injected: yes"),
                ("bad name", "v"),
                ("x-b", "t\tab"),
            ],
            b"",
            KEEP,
        );
        assert!(!out.contains("\r\nx-injected"));
        assert!(out.contains("x-a: one  x-injected: yes\r\n"));
        assert!(!out.contains("bad name"));
        assert!(out.contains("x-b: t\tab\r\n"));
    }

    #[test]
    fn an_invalid_status_is_sent_as_500() {
        for status in [0, 99, 100, 199, 600, 1000] {
            let out = written(status, &[("x-a", "1")], b"body", KEEP);
            assert_eq!(
                out,
                "HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\n\r\n"
            );
        }
    }

    #[test]
    fn large_bodies_are_written_in_full() {
        let body = vec![b'x'; 100_000];
        let mut out = Vec::new();
        write_response(&mut out, 200, &[], &body, KEEP).unwrap();
        assert!(out.ends_with(&body));
        assert!(String::from_utf8_lossy(&out[..60]).contains("content-length: 100000"));
    }
}
