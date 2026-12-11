use nextjs::{Request, Response};

pub fn GET(req: &Request) -> Response {
    // A HEAD request is answered by this handler, and its body is dropped.
    Response::new(200)
        .header("content-type", "text/plain")
        .header("x-method", req.method())
        .body("methods: get")
}

pub fn POST(_: &Request) -> Response {
    Response::new(201).body("methods: post")
}

pub fn PUT(_: &Request) -> Response {
    Response::new(200).body("methods: put")
}
