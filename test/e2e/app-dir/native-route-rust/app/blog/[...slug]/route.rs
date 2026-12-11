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
    let values = req.param_values("slug").map(|values| {
        let items: Vec<String> = values.iter().map(|value| json_string(value)).collect();
        format!("[{}]", items.join(","))
    });
    Response::new(200)
        .header("content-type", "application/json")
        .body(format!(
            r#"{{"slug":{},"joined":{},"path":{}}}"#,
            values.unwrap_or_else(|| "null".to_owned()),
            req.param("slug")
                .map_or_else(|| "null".to_owned(), json_string),
            json_string(req.path()),
        ))
}
