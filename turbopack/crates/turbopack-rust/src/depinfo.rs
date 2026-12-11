//! Reader for the Makefile-style dependency file cargo leaves beside a built binary
//! (`target/<profile>/<bin>.d`). It lists every source file rustc read, one rule per file.

/// The prerequisites of the first rule, in file order. The rules that follow it only repeat each
/// path as an empty target, and the `# env-dep:` comments describe environment reads.
///
/// Spaces inside a path are escaped as `\ `. A `: ` ends the target, so a Windows drive letter
/// (`C:\...`) in the target stays part of it.
pub(crate) fn parse(text: &str) -> Vec<String> {
    let Some(rule) = text.lines().next() else {
        return Vec::new();
    };
    let Some((_, prerequisites)) = rule.split_once(": ") else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    let mut current = String::new();
    let mut chars = prerequisites.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' if chars.peek() == Some(&' ') => {
                chars.next();
                current.push(' ');
            }
            ch if ch.is_whitespace() => {
                if !current.is_empty() {
                    paths.push(std::mem::take(&mut current));
                }
            }
            ch => current.push(ch),
        }
    }
    if !current.is_empty() {
        paths.push(current);
    }
    paths
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn reads_the_first_rule_only() {
        let text = "/t/target/debug/app: /p/route.rs /p/helper.rs \
                    /t/src/main.rs\n\n/p/route.rs:\n/p/helper.rs:\n/t/src/main.rs:\n\n# \
                    env-dep:X=Y\n";
        assert_eq!(
            parse(text),
            ["/p/route.rs", "/p/helper.rs", "/t/src/main.rs"]
        );
    }

    #[test]
    fn unescapes_spaces() {
        assert_eq!(
            parse("/t/app: /my\\ project/route.rs /t/src/main.rs\n"),
            ["/my project/route.rs", "/t/src/main.rs"]
        );
    }

    #[test]
    fn keeps_drive_letters() {
        assert_eq!(
            parse("C:\\t\\app.exe: C:\\p\\route.rs\n"),
            ["C:\\p\\route.rs"]
        );
    }

    #[test]
    fn tolerates_empty_input() {
        assert!(parse("").is_empty());
        assert!(parse("no rule here\n").is_empty());
        assert!(parse("/t/app:\n").is_empty());
    }
}
