//! A tiny HTTP/1.1 response reader shared by the crate's unit tests and its
//! integration tests. Standard library only.

use std::io::BufRead;

/// A parsed response. Header names are lowercase.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// Reads one response. `head_only` is for a response to `HEAD`, which has a length and no
/// body. `None` at end of input. Bodyless statuses (1xx, 204, 304) read no body.
pub fn read_reply<R: BufRead>(r: &mut R, head_only: bool) -> Option<Reply> {
    let mut line = String::new();
    if r.read_line(&mut line).ok()? == 0 {
        return None;
    }
    let status: u16 = line.split(' ').nth(1)?.trim().parse().ok()?;
    let mut headers = Vec::new();
    loop {
        line.clear();
        r.read_line(&mut line).ok()?;
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':')?;
        headers.push((name.to_ascii_lowercase(), value.trim().to_owned()));
    }
    let length = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .and_then(|(_, value)| value.parse::<usize>().ok());
    let mut body = Vec::new();
    if !head_only && status != 204 && status != 304 && status >= 200 {
        if let Some(length) = length {
            body.resize(length, 0);
            r.read_exact(&mut body).ok()?;
        }
    }
    Some(Reply {
        status,
        headers,
        body,
    })
}

/// Parses every response in `bytes`, one after another. Interim `100 Continue` responses
/// are skipped. `head_only` says they answer `HEAD` requests.
pub fn parse_replies(bytes: &[u8], head_only: bool) -> Vec<Reply> {
    let mut cursor = std::io::Cursor::new(bytes);
    let mut replies = Vec::new();
    while let Some(reply) = read_reply(&mut cursor, head_only) {
        if reply.status != 100 {
            replies.push(reply);
        }
    }
    replies
}
