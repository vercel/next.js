use nextjs::{Request, Response};

pub fn GET(_: &Request) -> Response {
    Response::new(200)
        .header("content-type", "application/json")
        .body(format!(r#"{{"pid":{}}}"#, std::process::id()))
}
