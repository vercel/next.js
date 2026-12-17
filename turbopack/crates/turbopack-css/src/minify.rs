use anyhow::{Result, anyhow};
use lightningcss::{
    stylesheet::{MinifyOptions, ParserOptions, PrinterOptions, StyleSheet},
    targets::Targets,
};

pub fn minify_css(
    code: &str,
    source_map: Option<&str>,
    targets: Targets,
) -> Result<(String, Option<String>)> {
    let mut stylesheet = StyleSheet::parse(
        code,
        ParserOptions {
            error_recovery: true,
            ..Default::default()
        },
    )
    .map_err(|error| anyhow!("failed to parse CSS: {error}"))?;
    stylesheet
        .minify(MinifyOptions {
            targets,
            ..Default::default()
        })
        .map_err(|error| anyhow!("failed to minify CSS: {error}"))?;
    let mut map = source_map.map(|_| parcel_sourcemap::SourceMap::new(""));
    let result = stylesheet.to_css(PrinterOptions {
        minify: true,
        source_map: map.as_mut(),
        targets,
        ..Default::default()
    })?;
    let map = match (map, source_map) {
        (Some(mut map), Some(original)) => {
            let mut original = parcel_sourcemap::SourceMap::from_json("", original)
                .map_err(|error| anyhow!("invalid CSS source map: {error}"))?;
            map.extends(&mut original)
                .map_err(|error| anyhow!("failed to compose CSS source map: {error}"))?;
            Some(
                map.to_json(None)
                    .map_err(|error| anyhow!("failed to write CSS source map: {error}"))?,
            )
        }
        _ => None,
    };
    Ok((result.code, map))
}

#[cfg(test)]
mod tests {
    use lightningcss::targets::{Browsers, BrowserslistConfig, Features, Targets};

    use super::minify_css;

    fn targets_for(query: &str, include: Features) -> Targets {
        let browsers = Browsers::from_browserslist_with_config(
            query.split(','),
            BrowserslistConfig {
                ignore_unknown_versions: true,
                ..Default::default()
            },
        )
        .unwrap();
        Targets {
            browsers,
            include,
            ..Default::default()
        }
    }

    #[test]
    fn minifies_and_traces_back_to_original_sources() {
        let (code, map) = minify_css(
            "/* comment */\np {\n  color: red;\n}\n",
            None,
            Targets::default(),
        )
        .unwrap();
        assert_eq!(code, "p{color:red}");
        assert!(map.is_none());

        let original = r#"{"version":3,"sources":["original.css"],"sourcesContent":["p { color: red }"],"names":[],"mappings":"AAAA;AACA;AACA;AACA"}"#;
        let (_, map) = minify_css(
            "p {\n  color: red;\n}\n",
            Some(original),
            Targets::default(),
        )
        .unwrap();
        let map = map.unwrap();
        assert!(map.contains(r#""sources":["original.css"]"#), "{map}");
        assert!(
            map.contains(r#""sourcesContent":["p { color: red }"]"#),
            "{map}"
        );
    }

    #[test]
    fn preserves_fallback_declarations_for_browser_targets() {
        let css = ".a { height: 100vh; height: 100dvh; color: red; color: oklch(0.7 0.15 180); \
                   width: 100px; width: min(100%, 500px); } @media (min-width: 600px) { .b { \
                   color: blue; } }";

        // Default browserslist targets include browsers predating oklch().
        let default_targets = targets_for(
            "chrome 111, edge 111, firefox 111, safari 16.4",
            Features::MediaRangeSyntax | Features::Nesting,
        );
        let (code, _) = minify_css(css, None, default_targets).unwrap();
        assert!(code.contains("color:red"), "{code}");
        assert!(code.contains("color:oklch("), "{code}");
        assert!(code.contains("@media (min-width:600px)"), "{code}");

        // Older browserslist targets also keep viewport-unit and min() fallbacks.
        let older_targets = targets_for(
            "chrome 70, safari 12",
            Features::MediaRangeSyntax | Features::Nesting,
        );
        let (code, _) = minify_css(css, None, older_targets).unwrap();
        assert!(code.contains("height:100vh"), "{code}");
        assert!(code.contains("height:100dvh"), "{code}");
        assert!(code.contains("color:red"), "{code}");
        assert!(code.contains("color:oklch("), "{code}");
        assert!(code.contains("width:100px"), "{code}");
        assert!(code.contains("width:min("), "{code}");
        assert!(code.contains("@media (min-width:600px)"), "{code}");
    }

    #[test]
    fn recovers_from_legacy_css_hacks() {
        let (code, _) =
            minify_css(".a { *zoom: 1; color: red; }", None, Targets::default()).unwrap();
        assert!(code.contains("color:red"), "{code}");
    }
}
