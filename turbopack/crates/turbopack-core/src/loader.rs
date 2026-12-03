use std::hash::Hash;

use bincode::{Decode, Encode};
use serde::{Deserialize, Serialize};
use turbo_rcstr::RcStr;
use turbo_tasks::{NonLocalValue, OperationValue, OrderedJsonMap, TaskInput};
use turbo_tasks_fs::FileSystemPath;

/// Whether a request uses webpack's match-resource syntax (`<match-resource>!=!<request>`), which
/// isn't supported.
pub fn is_match_resource_request(request: &str) -> bool {
    request
        .find("!=!")
        .is_some_and(|index| index > 0 && !request[..index].contains('!'))
}

/// Parse inline requests before splitting loader queries. The boolean suppresses configured
/// loaders; without pre/post loaders, `!`, `!!`, and `-!` have the same effect.
/// Match-resource requests (`!=!`) are not handled here.
pub fn parse_inline_loader_request(request: &str) -> Option<(bool, Vec<&str>, &str)> {
    if request.starts_with("data:")
        || request.starts_with("//")
        || is_match_resource_request(request)
    {
        return None;
    }
    if request
        .split(['!', '?', '#'])
        .next()
        .unwrap_or_default()
        .contains("://")
    {
        return None;
    }
    let (skip, rest) = if let Some(rest) = request.strip_prefix("!!") {
        (true, rest)
    } else if let Some(rest) = request.strip_prefix("-!") {
        (true, rest)
    } else if let Some(rest) = request.strip_prefix('!') {
        (true, rest)
    } else {
        (false, request)
    };
    if !skip && !rest.contains('!') {
        return None;
    }
    let mut segments = rest.split('!');
    let resource = segments.next_back().unwrap_or_default();
    Some((skip, segments.filter(|s| !s.is_empty()).collect(), resource))
}

/// Removes the loader runner's `\0` escapes up to the first unescaped character matching `stop`.
/// Returns the unescaped text and the byte offset of the stop character.
fn unescape_until(text: &str, stop: impl Fn(char) -> bool) -> (String, usize) {
    let mut unescaped = String::with_capacity(text.len());
    let mut chars = text.char_indices();
    while let Some((index, c)) = chars.next() {
        if c == '\0'
            && let Some((_, escaped)) = chars.next()
        {
            unescaped.push(escaped);
        } else if stop(c) {
            return (unescaped, index);
        } else {
            unescaped.push(c);
        }
    }
    (unescaped, text.len())
}

/// Splits an inline loader like webpack's `parseResourceWithoutFragment`: only an unescaped `?`
/// starts the options, so a `#` is part of the path. The options keep their escapes, which the
/// loader runner removes.
pub fn split_inline_loader(loader: &str) -> (String, &str) {
    let (path, end) = unescape_until(loader, |c| c == '?');
    (path, &loader[end..])
}

/// Splits an inline resource like webpack's `parseResource` into an unescaped path, an unescaped
/// query and a fragment.
pub fn split_inline_resource(resource: &str) -> (String, String, &str) {
    let (path, end) = unescape_until(resource, |c| c == '?' || c == '#');
    let rest = &resource[end..];
    let Some(query) = rest.strip_prefix('?') else {
        return (path, String::new(), rest);
    };
    let (query, end) = unescape_until(query, |c| c == '#');
    let fragment = &rest[1 + end..];
    (path, format!("?{query}"), fragment)
}

#[derive(
    Clone,
    PartialEq,
    Eq,
    Hash,
    Debug,
    Serialize,
    Deserialize,
    NonLocalValue,
    OperationValue,
    Encode,
    Decode,
)]
pub struct WebpackLoaderItem {
    pub loader: RcStr,
    /// Ordered: the options are passed to the loader, where key order is observable.
    #[serde(default)]
    pub options: OrderedJsonMap,
}

impl TaskInput for WebpackLoaderItem {
    fn is_transient(&self) -> bool {
        false
    }
}

/// Like `WebpackLoaderItem`, but with the loader path already resolved to a `FileSystemPath`.
#[derive(Clone, PartialEq, Eq, Hash, Debug, NonLocalValue, Encode, Decode)]
pub struct ResolvedWebpackLoaderItem {
    pub loader: FileSystemPath,
    pub options: OrderedJsonMap,
}

impl TaskInput for ResolvedWebpackLoaderItem {
    fn is_transient(&self) -> bool {
        false
    }
}

#[derive(Debug, Clone)]
#[turbo_tasks::value(shared, transparent)]
pub struct WebpackLoaderItems(pub Vec<WebpackLoaderItem>);

impl std::fmt::Display for WebpackLoaderItems {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut iter = self.0.iter();

        if let Some(first) = iter.next() {
            write!(f, "{}", first.loader)?;
            for remaining in iter {
                write!(f, ", {}", remaining.loader)?;
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_inline_loader_requests() {
        assert_eq!(parse_inline_loader_request("./a.js"), None);
        assert_eq!(
            parse_inline_loader_request("a-loader!./a.js"),
            Some((false, vec!["a-loader"], "./a.js"))
        );
        assert_eq!(
            parse_inline_loader_request("!!a?x=1!!b!./a.js?q#h"),
            Some((true, vec!["a?x=1", "b"], "./a.js?q#h"))
        );
        assert_eq!(
            parse_inline_loader_request("-!./a.js"),
            Some((true, vec![], "./a.js"))
        );
        assert_eq!(parse_inline_loader_request("data:text/js,a!b"), None);
        assert_eq!(parse_inline_loader_request("https://a.test/a!b"), None);
        assert_eq!(parse_inline_loader_request("./a.css!=!loader!./a.js"), None);
    }

    #[test]
    fn detects_match_resource_requests() {
        assert!(is_match_resource_request("./a.css!=!loader!./a.js"));
        assert!(!is_match_resource_request("!=!./a.js"));
        assert!(!is_match_resource_request("loader!./a!=!b"));
        assert!(!is_match_resource_request("loader!./a.js"));
    }

    #[test]
    fn splits_inline_loaders_like_webpack() {
        assert_eq!(split_inline_loader("./a.js"), ("./a.js".to_string(), ""));
        assert_eq!(
            split_inline_loader("./c#dir/a.js?x=1#y"),
            ("./c#dir/a.js".to_string(), "?x=1#y")
        );
        assert_eq!(
            split_inline_loader("/c\0#dir/a.js?x=a\0#b"),
            ("/c#dir/a.js".to_string(), "?x=a\0#b")
        );
        assert_eq!(
            split_inline_loader("./c\0?dir/a.js?x"),
            ("./c?dir/a.js".to_string(), "?x")
        );
    }

    #[test]
    fn splits_inline_resources_like_webpack() {
        assert_eq!(
            split_inline_resource("./a.js"),
            ("./a.js".to_string(), String::new(), "")
        );
        assert_eq!(
            split_inline_resource("./a.js?q#h"),
            ("./a.js".to_string(), "?q".to_string(), "#h")
        );
        assert_eq!(
            split_inline_resource("./a.js#h?q"),
            ("./a.js".to_string(), String::new(), "#h?q")
        );
        assert_eq!(
            split_inline_resource("/d\0#dir/a.js?x=a\0#b#h"),
            ("/d#dir/a.js".to_string(), "?x=a#b".to_string(), "#h")
        );
    }
}
