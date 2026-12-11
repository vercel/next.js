use crate::params::Param;

/// An incoming request, as the handler sees it.
///
/// Next.js selects the handler after routing, rewrites and `proxy.ts`, so the
/// request describes the final destination URL, including any `basePath`.
/// The private routing headers Next.js adds are removed before the handler runs.
#[derive(Debug)]
pub struct Request {
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) query: Vec<(String, String)>,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) params: Vec<Param>,
    pub(crate) body: Vec<u8>,
}

impl Request {
    /// The HTTP method, such as `"GET"`. A `HEAD` request served by the `GET`
    /// handler reports `"HEAD"`.
    pub fn method(&self) -> &str {
        &self.method
    }

    /// The request path as sent: percent-encoded, without the query string.
    pub fn path(&self) -> &str {
        &self.path
    }

    /// The first value of the query parameter `name`, percent-decoded.
    ///
    /// Decoding follows `application/x-www-form-urlencoded`: `+` is a space. Pairs with an
    /// invalid escape or a `;` are ignored. Bytes that are not valid UTF-8 become U+FFFD.
    pub fn query(&self, name: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    /// Every value of the query parameter `name`, in order.
    pub fn query_all(&self, name: &str) -> Vec<&str> {
        self.query
            .iter()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
            .collect()
    }

    /// The first value of the header `name`. The name is matched without regard to case.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// Every header as `(name, value)`, in the order received. Names are lowercase.
    /// A header sent twice appears twice. Bytes that are not valid UTF-8 become U+FFFD.
    pub fn headers(&self) -> &[(String, String)] {
        &self.headers
    }

    /// A decoded route parameter. A catch-all parameter joins its segments with `/`.
    /// `None` when the route has no such parameter, or an optional catch-all matched nothing.
    pub fn param(&self, name: &str) -> Option<&str> {
        self.params
            .iter()
            .find(|param| param.name == name)
            .map(|param| param.joined.as_str())
    }

    /// The individual decoded segments of a route parameter. A single dynamic segment has
    /// one value. Unlike [`Request::param`], this tells an encoded slash inside a segment
    /// (`a%2Fb`) from the separator between catch-all segments.
    pub fn param_values(&self, name: &str) -> Option<&[String]> {
        self.params
            .iter()
            .find(|param| param.name == name)
            .map(|param| param.values.as_slice())
    }

    /// The request body. The whole body is read before the handler runs.
    pub fn body(&self) -> &[u8] {
        &self.body
    }
}
