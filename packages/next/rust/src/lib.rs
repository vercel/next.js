//! The Next.js Rust SDK, used by experimental `route.rs` Route Handlers.
//!
//! A route file defines one public function per HTTP method. Each takes a
//! [`Request`] and returns a [`Response`]:
//!
//! ```
//! # #![allow(non_snake_case)]
//! use nextjs::{Request, Response};
//!
//! pub fn GET(req: &Request) -> Response {
//!     Response::new(200)
//!         .header("content-type", "text/plain; charset=utf-8")
//!         .body(format!("hello {}", req.query("name").unwrap_or("world")))
//! }
//! ```
//!
//! A program generated for Next.js serves these functions. Application code
//! uses only the types above.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

mod http;
mod params;
mod request;
mod response;
mod server;

pub use request::Request;
pub use response::Response;

/// A route handler: one function per HTTP method in `route.rs`.
pub type Handler = fn(&Request) -> Response;

/// Called by the program Next.js generates. Not part of the route API.
#[doc(hidden)]
pub mod __private {
    pub use crate::server::{Route, serve};
}

// The test helpers that parse HTTP responses are shared with the integration tests.
#[cfg(test)]
#[path = "../tests/common/reply.rs"]
mod reply;
