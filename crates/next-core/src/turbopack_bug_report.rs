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
