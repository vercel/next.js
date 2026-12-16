use lightningcss::{
    rules::{CssRule, CssRuleList},
    selector::{Component, PseudoClass, Selector},
};

/// Checks whether the rules require CSS Module-local names and introduce no global definitions.
/// Call this on a CSS Modules AST before transforms or reference extraction. The caller must also
/// account for parsing/validation failures and any external dependencies.
pub(crate) fn rules_are_local_only(rules: &CssRuleList<'_>) -> bool {
    rules.0.iter().all(|rule| match rule {
        CssRule::Style(rule) => {
            rule.rules.0.is_empty()
                && !rule.selectors.0.is_empty()
                && rule.selectors.0.iter().all(selector_has_local_anchor)
        }
        CssRule::Media(rule) => rules_are_local_only(&rule.rules),
        CssRule::Supports(rule) => rules_are_local_only(&rule.rules),
        // This includes @import, global registrations, and @layer (which can establish layer
        // order even if none of its selectors match).
        _ => false,
    })
}

fn selector_has_local_anchor(selector: &Selector<'_>) -> bool {
    selector
        .iter_raw_parse_order_from(0)
        .any(|component| match component {
            Component::Class(_) | Component::ID(_) => true,
            Component::NonTSPseudoClass(PseudoClass::Local { selector }) => {
                selector_has_local_anchor(selector)
            }
            // Don't count names inside :global(), :not() or other unproven selector constructs.
            _ => false,
        })
}

#[cfg(all(test, not(miri)))]
mod tests {
    use lightningcss::{
        css_modules::Config,
        stylesheet::{ParserOptions, StyleSheet},
    };

    use super::rules_are_local_only;

    #[test]
    fn proves_local_only_rules() {
        for (css, expected) in [
            ("/* empty */", true),
            (".local, #icon { color: red }", true),
            (":local(.local) { color: red }", true),
            (".local > :global(.child) { color: red }", true),
            (":global(.parent) .local { color: red }", true),
            (
                "@media print { @supports (display: grid) { .local { color: red } } }",
                true,
            ),
            (":root { --theme: red }", false),
            ("html, body { color: red }", false),
            (":global(.local) { color: red }", false),
            (".local, :global(.child) { color: red }", false),
            (":not(.local) { color: red }", false),
            (":is(.local, body) { color: red }", false),
            (":where(.local, #icon) { color: red }", false),
            (".local { & > span { color: red } }", false),
            (
                "@supports (display: grid) { :root { --theme: red } }",
                false,
            ),
            ("@layer base;", false),
            ("@layer base { .local { color: red } }", false),
            (
                "@font-face { font-family: Test; src: url(test.woff2) }",
                false,
            ),
            (
                "@property --foo { syntax: '<color>'; inherits: false; initial-value: red }",
                false,
            ),
            ("@keyframes spin { to { opacity: 0 } }", false),
            ("@import 'base.css'; .local { color: red }", false),
            (
                "@import 'https://example.test/base.css' layer(base);",
                false,
            ),
        ] {
            let sheet = StyleSheet::parse(
                css,
                ParserOptions {
                    css_modules: Some(Config::default()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(rules_are_local_only(&sheet.rules), expected, "{css}");
        }
    }
}
