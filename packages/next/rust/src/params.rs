//! Route patterns, path parameter extraction, and percent-decoding.
//!
//! This ports the Go handler's matcher (`go_route_handler.go`) so that both
//! languages return the same parameters for the same path.

/// A decoded route parameter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Param {
    pub(crate) name: String,
    pub(crate) values: Vec<String>,
    /// The values joined with `/`.
    pub(crate) joined: String,
}

impl Param {
    fn new(name: &str, values: Vec<String>) -> Self {
        // Next's parameter normalization, applied after matching and without changing the path.
        let values: Vec<String> = values
            .into_iter()
            .map(|value| match value.strip_prefix("_NEXTSEP_") {
                Some(rest) => rest.to_owned(),
                None => value,
            })
            .collect();
        Self {
            name: name.to_owned(),
            joined: values.join("/"),
            values,
        }
    }
}

/// One `/`-separated part of a route pattern.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Segment {
    Static(String),
    /// `[name]`
    Dynamic(String),
    /// `[...name]`
    CatchAll(String),
    /// `[[...name]]`
    OptionalCatchAll(String),
}

/// The outcome of matching a request path against a route pattern.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PathMatch {
    Matched(Vec<Param>),
    NoMatch,
    /// A segment has a bad percent-escape or is not valid UTF-8.
    Invalid,
}

fn path_segments(path: &str) -> Vec<&str> {
    let path = path.strip_prefix('/').unwrap_or(path);
    let path = path.strip_suffix('/').unwrap_or(path);
    if path.is_empty() {
        Vec::new()
    } else {
        path.split('/').collect()
    }
}

pub(crate) fn parse_pattern(pattern: &str) -> Vec<Segment> {
    path_segments(pattern)
        .into_iter()
        .map(|segment| {
            if let Some(name) = segment
                .strip_prefix("[[...")
                .and_then(|s| s.strip_suffix("]]"))
            {
                Segment::OptionalCatchAll(name.to_owned())
            } else if let Some(name) = segment
                .strip_prefix("[...")
                .and_then(|s| s.strip_suffix(']'))
            {
                Segment::CatchAll(name.to_owned())
            } else if let Some(name) = segment.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                Segment::Dynamic(name.to_owned())
            } else {
                Segment::Static(segment.to_owned())
            }
        })
        .collect()
}

fn set(params: &mut Vec<Param>, name: &str, values: Vec<String>) {
    let param = Param::new(name, values);
    match params.iter_mut().find(|existing| existing.name == name) {
        Some(existing) => *existing = param,
        None => params.push(param),
    }
}

/// Matches an escaped request path against a route pattern. Every segment is decoded once.
/// As in the Go handler, all segments are decoded before any is compared, so an invalid
/// escape is reported even when the path would not match, but an empty segment ends the
/// match first.
pub(crate) fn match_path(pattern: &[Segment], escaped_path: &str) -> PathMatch {
    let mut segments: Vec<String> = Vec::new();
    for encoded in path_segments(escaped_path) {
        if encoded.is_empty() {
            return PathMatch::NoMatch;
        }
        let decoded =
            percent_decode(encoded, false).and_then(|bytes| String::from_utf8(bytes).ok());
        match decoded {
            Some(decoded) => segments.push(decoded),
            None => return PathMatch::Invalid,
        }
    }
    let mut params: Vec<Param> = Vec::new();
    let mut index = 0;
    for segment in pattern {
        match segment {
            Segment::OptionalCatchAll(name) => {
                if index < segments.len() {
                    set(&mut params, name, segments[index..].to_vec());
                }
                index = segments.len();
                break;
            }
            Segment::CatchAll(name) => {
                if index == segments.len() {
                    return PathMatch::NoMatch;
                }
                set(&mut params, name, segments[index..].to_vec());
                index = segments.len();
                break;
            }
            Segment::Dynamic(name) => {
                if index == segments.len() {
                    return PathMatch::NoMatch;
                }
                set(&mut params, name, vec![segments[index].clone()]);
                index += 1;
            }
            Segment::Static(expected) => {
                if index == segments.len() || *expected != segments[index] {
                    return PathMatch::NoMatch;
                }
                index += 1;
            }
        }
    }
    if index != segments.len() {
        return PathMatch::NoMatch;
    }
    PathMatch::Matched(params)
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Percent-decodes `input`. `None` when a `%` is not followed by two hex digits.
/// With `plus_as_space`, `+` becomes a space (query strings, not paths).
pub(crate) fn percent_decode(input: &str, plus_as_space: bool) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let high = hex_value(*bytes.get(i + 1)?)?;
                let low = hex_value(*bytes.get(i + 2)?)?;
                out.push(high << 4 | low);
                i += 3;
            }
            b'+' if plus_as_space => {
                out.push(b' ');
                i += 1;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    Some(out)
}

/// Parses a raw query string into decoded `(name, value)` pairs, the way Go's
/// `url.ParseQuery` does: pairs split on `&`, empty pairs and pairs containing `;`
/// or an invalid escape are skipped.
pub(crate) fn parse_query(raw: &str) -> Vec<(String, String)> {
    let decode = |text: &str| {
        percent_decode(text, true).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    };
    let mut pairs = Vec::new();
    for pair in raw.split('&') {
        if pair.is_empty() || pair.contains(';') {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if let (Some(key), Some(value)) = (decode(key), decode(value)) {
            pairs.push((key, value));
        }
    }
    pairs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matched(pattern: &str, path: &str) -> Option<Vec<(String, Vec<String>, String)>> {
        match match_path(&parse_pattern(pattern), path) {
            PathMatch::Matched(params) => Some(
                params
                    .into_iter()
                    .map(|p| (p.name, p.values, p.joined))
                    .collect(),
            ),
            _ => None,
        }
    }

    fn one(pattern: &str, path: &str, name: &str) -> Option<(Vec<String>, String)> {
        matched(pattern, path)?
            .into_iter()
            .find(|(n, _, _)| n == name)
            .map(|(_, values, joined)| (values, joined))
    }

    fn values(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    // The table in route-go.mdx, asserted for the Rust matcher too.
    #[test]
    fn documented_parameter_table() {
        assert_eq!(
            one("/items/[slug]", "/items/a", "slug"),
            Some((values(&["a"]), "a".into()))
        );
        assert_eq!(
            one("/blog/[...slug]", "/blog/a/b", "slug"),
            Some((values(&["a", "b"]), "a/b".into()))
        );
        assert_eq!(
            one("/blog/[...slug]", "/blog/a%2Fb/c", "slug"),
            Some((values(&["a/b", "c"]), "a/b/c".into()))
        );
        // An optional catch-all that matched nothing has no parameter at all.
        assert_eq!(matched("/blog/[[...slug]]", "/blog"), Some(vec![]));
        assert_eq!(
            one("/blog/[[...slug]]", "/blog/x/y", "slug"),
            Some((values(&["x", "y"]), "x/y".into()))
        );
    }

    #[test]
    fn segments_are_decoded_once() {
        assert_eq!(
            one("/items/[slug]", "/items/a%2520b", "slug").unwrap().1,
            "a%20b"
        );
        assert_eq!(
            one("/items/[slug]", "/items/%E3%81%82", "slug").unwrap().1,
            "あ"
        );
        // A plus is a plus in a path.
        assert_eq!(one("/items/[slug]", "/items/a+b", "slug").unwrap().1, "a+b");
    }

    #[test]
    fn required_catch_all_needs_a_segment() {
        assert_eq!(matched("/blog/[...slug]", "/blog"), None);
        assert_eq!(matched("/blog/[...slug]", "/blog/"), None);
    }

    #[test]
    fn mismatches_do_not_match() {
        assert_eq!(matched("/items/[slug]", "/items"), None);
        assert_eq!(matched("/items/[slug]", "/items/a/b"), None);
        assert_eq!(matched("/items/[slug]", "/other/a"), None);
        assert_eq!(matched("/api/hello", "/api/hello/extra"), None);
        assert_eq!(matched("/api/hello", "/api"), None);
    }

    #[test]
    fn static_routes_compare_decoded_segments() {
        assert_eq!(matched("/api/hello", "/api/hello"), Some(vec![]));
        assert_eq!(matched("/api/hello", "/api/hell%6F"), Some(vec![]));
        assert_eq!(matched("/", "/"), Some(vec![]));
        assert_eq!(matched("/caf\u{e9}", "/caf%C3%A9"), Some(vec![]));
    }

    #[test]
    fn one_trailing_slash_is_ignored_and_empty_segments_do_not_match() {
        assert_eq!(matched("/api/hello", "/api/hello/"), Some(vec![]));
        assert_eq!(matched("/api/hello", "/api//hello"), None);
        assert_eq!(matched("/blog/[...slug]", "/blog/a//b"), None);
    }

    #[test]
    fn invalid_escapes_and_utf8_are_reported() {
        let pattern = parse_pattern("/items/[slug]");
        assert_eq!(match_path(&pattern, "/items/%zz"), PathMatch::Invalid);
        assert_eq!(match_path(&pattern, "/items/%2"), PathMatch::Invalid);
        assert_eq!(match_path(&pattern, "/items/%ff"), PathMatch::Invalid);
        // All segments are decoded before any is compared: a path that would not match
        // is still invalid when a later segment has a bad escape.
        assert_eq!(match_path(&pattern, "/other/a/%zz"), PathMatch::Invalid);
        // An empty segment ends the match before a later bad escape is seen.
        assert_eq!(match_path(&pattern, "/other//%zz"), PathMatch::NoMatch);
    }

    #[test]
    fn nextsep_prefix_is_removed_from_values_only_after_matching() {
        assert_eq!(
            one("/items/[slug]", "/items/_NEXTSEP_a", "slug"),
            Some((values(&["a"]), "a".into()))
        );
        assert_eq!(
            one("/blog/[...slug]", "/blog/_NEXTSEP_a/_NEXTSEP_b", "slug"),
            Some((values(&["a", "b"]), "a/b".into()))
        );
        // Only one prefix is removed.
        assert_eq!(
            one("/items/[slug]", "/items/_NEXTSEP__NEXTSEP_a", "slug")
                .unwrap()
                .1,
            "_NEXTSEP_a"
        );
        // Static segments are compared without any such normalization.
        assert_eq!(matched("/items", "/_NEXTSEP_items"), None);
    }

    #[test]
    fn base_path_is_part_of_the_pattern() {
        assert_eq!(
            one("/docs/users/[id]", "/docs/users/7", "id").unwrap().1,
            "7"
        );
        assert_eq!(matched("/docs/users/[id]", "/users/7"), None);
    }

    #[test]
    fn several_parameters_are_extracted() {
        let params = matched("/[team]/users/[id]/[[...rest]]", "/a/users/7/x").unwrap();
        let names: Vec<&str> = params.iter().map(|(n, _, _)| n.as_str()).collect();
        assert_eq!(names, ["team", "id", "rest"]);
    }

    #[test]
    fn query_strings_decode_like_go() {
        let pairs = |raw| parse_query(raw);
        let s = |a: &str, b: &str| (a.to_owned(), b.to_owned());
        assert_eq!(pairs(""), vec![]);
        assert_eq!(
            pairs("query=hello&tag=go&tag=next"),
            vec![s("query", "hello"), s("tag", "go"), s("tag", "next")]
        );
        assert_eq!(pairs("a=b+c%20d"), vec![s("a", "b c d")]);
        assert_eq!(pairs("flag&x="), vec![s("flag", ""), s("x", "")]);
        assert_eq!(pairs("a=1=2"), vec![s("a", "1=2")]);
        assert_eq!(pairs("&&a=1&"), vec![s("a", "1")]);
        // Pairs with a bad escape or a semicolon are dropped, the rest survive.
        assert_eq!(pairs("a=%zz&b=2"), vec![s("b", "2")]);
        assert_eq!(pairs("a=1;b=2&c=3"), vec![s("c", "3")]);
        assert_eq!(pairs("%E3%81%82=%E3%81%84"), vec![s("あ", "い")]);
        assert_eq!(pairs("a=%ff"), vec![s("a", "\u{fffd}")]);
    }
}
