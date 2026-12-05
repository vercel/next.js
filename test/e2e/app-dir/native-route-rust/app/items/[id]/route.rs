use nextjs::{Request, Response};

/// A JSON string literal for `text`.
fn json_string(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn GET(req: &Request) -> Response {
    let query = req
        .query("q")
        .map_or_else(|| "null".to_owned(), json_string);
    Response::new(200)
        .header("content-type", "application/json")
        .body(format!(
            r#"{{"id":{},"path":{},"q":{}}}"#,
            json_string(req.param("id").unwrap_or_default()),
            json_string(req.path()),
            query,
        ))
}
