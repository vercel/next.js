use nextjs::{Request, Response};

pub fn POST(req: &Request) -> Response {
    Response::new(201)
        .header("content-type", "application/octet-stream")
        .body(req.body().to_vec())
}
