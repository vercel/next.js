//! A worker with the route table a generated `main.rs` would have. The integration tests
//! start it and speak the Next.js protocol to it, so it covers every behavior they check.
//!
//! Run it the way Next.js does: set `__NEXT_GO_TOKEN`, read the ready line from stdout,
//! and close stdin to stop it.

#![allow(non_snake_case)]

use nextjs::__private::{Route, serve};

/// Each module stands for one `route.rs` file.
mod api_hello {
    use nextjs::{Request, Response};

    pub fn GET(req: &Request) -> Response {
        Response::new(200)
            .header("content-type", "application/json")
            .body(format!(
                r#"{{"message":"Hello from Rust!","method":{},"path":{}}}"#,
                super::json_string(req.method()),
                super::json_string(req.path())
            ))
    }

    pub fn POST(req: &Request) -> Response {
        Response::new(201)
            .header("content-type", "application/octet-stream")
            .body(req.body().to_vec())
    }
}

mod api_submit {
    use nextjs::{Request, Response};

    pub fn POST(_: &Request) -> Response {
        Response::new(202)
    }
}

mod api_slow {
    use nextjs::{Request, Response};

    pub fn GET(_: &Request) -> Response {
        std::thread::sleep(std::time::Duration::from_millis(1500));
        Response::new(200).body("slow done")
    }
}

mod api_panic {
    use nextjs::{Request, Response};

    pub fn GET(_: &Request) -> Response {
        panic!("this handler always panics")
    }
}

mod api_cookies {
    use nextjs::{Request, Response};

    pub fn GET(_: &Request) -> Response {
        Response::new(200)
            .header("set-cookie", "theme=dark; Path=/; HttpOnly")
            .header("set-cookie", "lang=ja; Path=/")
            .body("cookies set")
    }
}

mod api_query {
    use nextjs::{Request, Response};

    pub fn GET(req: &Request) -> Response {
        let tags: Vec<String> = req
            .query_all("tag")
            .into_iter()
            .map(super::json_string)
            .collect();
        Response::new(200)
            .header("content-type", "application/json")
            .body(format!(
                r#"{{"query":{},"tags":[{}]}}"#,
                super::json_option(req.query("query")),
                tags.join(",")
            ))
    }
}

mod api_headers {
    use nextjs::{Request, Response};

    pub fn GET(req: &Request) -> Response {
        let names: Vec<String> = req
            .headers()
            .iter()
            .map(|(name, _)| super::json_string(name))
            .collect();
        Response::new(200)
            .header("content-type", "application/json")
            .body(format!(
                r#"{{"names":[{}],"test":{}}}"#,
                names.join(","),
                super::json_option(req.header("X-Test"))
            ))
    }
}

/// The handler for every route that reads the `slug` or `id` parameter.
mod params {
    use nextjs::{Request, Response};

    pub fn GET(req: &Request) -> Response {
        let name = if req.param("id").is_some() {
            "id"
        } else {
            "slug"
        };
        let values: Vec<String> = req
            .param_values(name)
            .unwrap_or_default()
            .iter()
            .map(|value| super::json_string(value))
            .collect();
        Response::new(200)
            .header("content-type", "application/json")
            .body(format!(
                r#"{{"param":{},"values":[{}],"present":{}}}"#,
                super::json_option(req.param(name)),
                values.join(","),
                req.param_values(name).is_some()
            ))
    }
}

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

fn json_option(text: Option<&str>) -> String {
    text.map_or_else(|| "null".to_owned(), json_string)
}

static ROUTES: &[Route] = &[
    Route {
        id: "/api/hello",
        pattern: "/api/hello",
        methods: &[("GET", api_hello::GET), ("POST", api_hello::POST)],
    },
    Route {
        id: "/api/submit",
        pattern: "/api/submit",
        methods: &[("POST", api_submit::POST)],
    },
    Route {
        id: "/api/slow",
        pattern: "/api/slow",
        methods: &[("GET", api_slow::GET)],
    },
    Route {
        id: "/api/panic",
        pattern: "/api/panic",
        methods: &[("GET", api_panic::GET)],
    },
    Route {
        id: "/api/cookies",
        pattern: "/api/cookies",
        methods: &[("GET", api_cookies::GET)],
    },
    Route {
        id: "/api/query",
        pattern: "/api/query",
        methods: &[("GET", api_query::GET)],
    },
    Route {
        id: "/api/headers",
        pattern: "/api/headers",
        methods: &[("GET", api_headers::GET)],
    },
    Route {
        id: "/items/[slug]",
        pattern: "/items/[slug]",
        methods: &[("GET", params::GET)],
    },
    Route {
        id: "/blog/[...slug]",
        pattern: "/blog/[...slug]",
        methods: &[("GET", params::GET)],
    },
    Route {
        id: "/docs/[[...slug]]",
        pattern: "/docs/[[...slug]]",
        methods: &[("GET", params::GET)],
    },
    // The route ID has no basePath, the pattern does: this route is served under `/base`.
    Route {
        id: "/users/[id]",
        pattern: "/base/users/[id]",
        methods: &[("GET", params::GET)],
    },
];

fn main() {
    serve(ROUTES)
}
