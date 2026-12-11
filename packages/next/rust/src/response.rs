/// A response built by a handler.
///
/// `content-length`, `transfer-encoding` and `connection` are set by the SDK; values a
/// handler sets for them are ignored (a `HEAD` response may set `content-length`).
#[derive(Debug)]
#[must_use]
pub struct Response {
    pub(crate) status: u16,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Vec<u8>,
}

impl Response {
    /// A response with `status`, no headers and an empty body. A status outside
    /// 200 to 599 is sent as 500.
    pub fn new(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    /// Appends a header. Calling it twice with the same name sends two fields, which is how
    /// several `Set-Cookie` headers are sent.
    pub fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }

    /// Sets the body, replacing any earlier one.
    pub fn body(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = body.into();
        self
    }
}
