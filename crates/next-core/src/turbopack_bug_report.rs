//! The prefilled bug report that is suggested when Turbopack hits an unexpected internal error.

/// Returns the URL of a prefilled bug report for `internal_error`, which includes the
/// `turbopack_version` (git sha) and `next_version`.
///
/// `next_version` should be the runtime version of the `next` package passed from JavaScript: the
/// version in `packages/next/package.json` at compile time is normalized to `0.0.0` by CI before
/// building the native bindings.
pub fn turbopack_bug_report_url(
    internal_error: &str,
    turbopack_version: &str,
    next_version: &str,
) -> String {
    let title = format!(
        "Turbopack Error: {}",
        internal_error.lines().next().unwrap_or("Unknown")
    );
    let version_str =
        format!("Turbopack version: `{turbopack_version}`\nNext.js version: `{next_version}`");
    format!(
        "https://bugs.nextjs.org/search?category=turbopack-error-report&title={}&body={}&labels=Turbopack,Turbopack%20Panic%20Backtrace",
        urlencoding::encode(&title),
        urlencoding::encode(&format!(
            "{version_str}\n\nError message:\n```\n{internal_error}\n```"
        ))
    )
}

#[cfg(test)]
mod tests {
    use super::turbopack_bug_report_url;

    /// Returns the URL-decoded value of the query parameter `name` in `url`.
    fn query_param(url: &str, name: &str) -> String {
        let (_, query) = url.split_once('?').expect("the URL should have a query");
        let value = query
            .split('&')
            .find_map(|pair| pair.strip_prefix(name)?.strip_prefix('='))
            .unwrap_or_else(|| panic!("the URL should have a `{name}` query parameter"));
        urlencoding::decode(value).unwrap().into_owned()
    }

    #[test]
    fn bug_report_url_contains_the_given_versions() {
        let url = turbopack_bug_report_url("boom\nsecond line", "abc1234", "16.4.2");

        assert!(
            url.starts_with("https://bugs.nextjs.org/search?category=turbopack-error-report&"),
            "{url}"
        );
        assert!(
            url.ends_with("&labels=Turbopack,Turbopack%20Panic%20Backtrace"),
            "{url}"
        );
        assert_eq!(query_param(&url, "title"), "Turbopack Error: boom");
        assert_eq!(
            query_param(&url, "body"),
            "Turbopack version: `abc1234`\nNext.js version: `16.4.2`\n\nError \
             message:\n```\nboom\nsecond line\n```"
        );
    }

    #[test]
    fn bug_report_url_title_falls_back_for_an_empty_error() {
        let url = turbopack_bug_report_url("", "abc1234", "16.4.2");

        assert_eq!(query_param(&url, "title"), "Turbopack Error: Unknown");
    }
}
