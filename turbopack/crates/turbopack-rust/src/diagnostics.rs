//! Reader for the JSON stream `cargo build --message-format=json` writes to stdout.
use std::{collections::BTreeSet, path::PathBuf, process::Output};

use serde::Deserialize;

#[derive(Deserialize)]
struct Line {
    reason: String,
    message: Option<Diagnostic>,
    target: Option<Target>,
    executable: Option<PathBuf>,
    manifest_path: Option<PathBuf>,
}

#[derive(Deserialize)]
struct Diagnostic {
    level: String,
    rendered: Option<String>,
}

#[derive(Deserialize)]
struct Target {
    name: String,
    kind: Vec<String>,
}

#[derive(Debug, Default)]
pub(crate) struct Report {
    /// Where cargo wrote the requested binary, if it got that far.
    pub executable: Option<PathBuf>,
    /// Every rendered compiler diagnostic, in the order the compiler emitted them.
    pub rendered: Vec<String>,
    /// Whether any of them is an error. Warnings alone do not explain a failed build.
    pub has_error: bool,
    /// The manifest of every package cargo built or found up to date. The binary's dep-info
    /// lists the sources rustc read, but not the manifests that configure them.
    pub manifests: BTreeSet<PathBuf>,
}

/// Lines that are not JSON are skipped: they cannot be diagnostics.
pub(crate) fn parse(stdout: &[u8], bin_name: &str) -> Report {
    let mut report = Report::default();
    for line in stdout.split(|byte| *byte == b'\n') {
        let Ok(line) = serde_json::from_slice::<Line>(line) else {
            continue;
        };
        match line.reason.as_str() {
            "compiler-message" => {
                let Some(message) = line.message else {
                    continue;
                };
                report.has_error |= message.level == "error" || message.level.contains("internal");
                report.rendered.extend(message.rendered);
            }
            "compiler-artifact" => {
                report.manifests.extend(line.manifest_path);
                let is_requested_bin = line
                    .target
                    .is_some_and(|target| target.name == bin_name && target.kind == ["bin"]);
                if is_requested_bin && line.executable.is_some() {
                    report.executable = line.executable;
                }
            }
            _ => {}
        }
    }
    report
}

/// The text shown for a failed build. Compiler diagnostics already name the files, lines and
/// columns, so they are shown as they are. Failures that are not compiler diagnostics (a bad
/// manifest, an unresolvable dependency offline, a failing build script) only exist on stderr.
pub(crate) fn failure_message(report: &Report, output: &Output) -> String {
    if report.has_error {
        return report.rendered.concat().trim_end().to_string();
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stderr = stderr.trim();
    if stderr.is_empty() {
        format!("cargo exited with {}", output.status)
    } else {
        stderr.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn collects_diagnostics_and_the_requested_binary() {
        let stdout = br#"{"reason":"compiler-artifact","manifest_path":"/p/dep/Cargo.toml","target":{"name":"dep","kind":["lib"]},"executable":null}
{"reason":"compiler-message","message":{"level":"warning","rendered":"warning: unused\n\n"}}
not json
{"reason":"compiler-message","message":{"level":"error","rendered":"error: boom\n\n"}}
{"reason":"compiler-artifact","manifest_path":"/t/Cargo.toml","target":{"name":"app","kind":["bin"]},"executable":"/t/target/debug/app"}
{"reason":"build-finished","success":true}
"#;
        let report = parse(stdout, "app");
        assert_eq!(report.rendered, ["warning: unused\n\n", "error: boom\n\n"]);
        assert!(report.has_error);
        assert_eq!(
            report.executable.as_deref(),
            Some(std::path::Path::new("/t/target/debug/app"))
        );
        assert!(parse(stdout, "other").executable.is_none());
        assert_eq!(
            report.manifests.iter().collect::<Vec<_>>(),
            [
                std::path::Path::new("/p/dep/Cargo.toml"),
                std::path::Path::new("/t/Cargo.toml")
            ]
        );
    }
}
