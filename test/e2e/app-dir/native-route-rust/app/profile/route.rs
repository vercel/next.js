use nextjs::{Request, Response};

pub fn GET(_: &Request) -> Response {
    // `debug_assertions` is on in cargo's dev profile and off in its release profile.
    Response::new(200)
        .header("content-type", "application/json")
        .body(format!(
            r#"{{"debugAssertions":{}}}"#,
            cfg!(debug_assertions)
        ))
}
