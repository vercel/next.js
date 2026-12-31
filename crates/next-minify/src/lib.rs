#![doc = include_str!("../README.md")]

use std::collections::BTreeMap;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use swc_next_allocator::Allocator;
use swc_next_ecma_ast::SourceType;
use swc_next_ecma_codegen::{Comments, Options as GeneratorOptions, generate};
use swc_next_ecma_minifier::{
    CompressOptions as SwcCompressOptions, DefineValue, MangleOptions as SwcMangleOptions,
    Minifier, MinifierOptions,
};
use swc_next_ecma_parser::{
    CommentMode, NoTokenParserConfig, Options as ParserOptions, Parser, Severity,
};

/// The newest ECMAScript edition that compression may introduce syntax of. SWC's `ecma` option
/// defaulted to ES5, which keeps minification from raising the syntax level of the code.
const COMPRESS_TARGET: u16 = 5;

/// The name of the input in a source map that is not composed with an input source map.
const INPUT_NAME: &str = "<anon>";

/// Minify options, a subset of SWC's `JsMinifyOptions`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MinifyOptions {
    /// `false` disables compression. Enabled by default.
    #[serde(default)]
    pub compress: Option<BoolOr<CompressOptions>>,
    /// `false` disables name mangling. Enabled by default.
    #[serde(default)]
    pub mangle: Option<BoolOr<MangleOptions>>,
    /// `true` parses the input as a module, `"unknown"` as a module only when it has module
    /// syntax. Defaults to a script.
    #[serde(default)]
    pub module: Option<ModuleOption>,
    /// `true`, or the input's source map as `{ content }`, generates a source map. Without an
    /// input source map, the map embeds the input as its source.
    #[serde(default)]
    pub source_map: Option<BoolOr<SourceMapOptions>>,
    #[serde(default, alias = "format")]
    pub output: OutputOptions,
    /// Keep class names, in both compression and mangling.
    #[serde(default)]
    pub keep_classnames: bool,
    /// Keep function names, in both compression and mangling.
    #[serde(default)]
    pub keep_fnames: bool,
    /// Also compress and mangle top-level bindings. Always on for a module.
    #[serde(default)]
    pub toplevel: Option<bool>,
}

/// A boolean shorthand or an options object.
#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum BoolOr<T> {
    Bool(bool),
    Options(T),
}

impl<T: Default> BoolOr<T> {
    /// The options, `None` when disabled. `default_enabled` applies when the option is omitted.
    fn into_options(value: Option<Self>, default_enabled: bool) -> Option<T> {
        match value {
            None => default_enabled.then(T::default),
            Some(Self::Bool(enabled)) => enabled.then(T::default),
            Some(Self::Options(options)) => Some(options),
        }
    }
}

/// The `module` option: a boolean or `"unknown"`.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum ModuleOption {
    Bool(bool),
    Name(String),
}

/// Compression options, with the names of SWC's (Terser's) compress options.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompressOptions {
    /// `false` or `0` disables inlining of function calls. SWC Next has no inlining levels.
    #[serde(default)]
    pub inline: Option<InlineOption>,
    /// Global names and property chains to replace with constants, such as
    /// `{ "process.env.NODE_ENV": "production" }`. Values are `null`, booleans, numbers, or
    /// strings.
    #[serde(default)]
    pub global_defs: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub keep_classnames: bool,
    #[serde(default)]
    pub keep_fnames: bool,
    #[serde(default)]
    pub drop_console: bool,
    #[serde(default)]
    pub pure_funcs: Vec<String>,
    #[serde(default, alias = "top_level")]
    pub toplevel: Option<bool>,
}

/// The `compress.inline` option: a boolean or a Terser inlining level.
#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum InlineOption {
    Bool(bool),
    Level(u8),
}

/// Name mangling options, with the names of SWC's mangle options.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MangleOptions {
    /// Names that are never mangled and that mangled names never take.
    #[serde(default)]
    pub reserved: Vec<String>,
    /// Generate mangled names in a fixed order (`a`, `b`, `c`, ...) instead of ordering them by
    /// the character frequency of the input.
    #[serde(default)]
    pub disable_char_freq: bool,
    #[serde(default, alias = "keep_classnames")]
    pub keep_class_names: bool,
    #[serde(default, alias = "keep_fnames")]
    pub keep_fn_names: bool,
    #[serde(default, alias = "toplevel")]
    pub top_level: Option<bool>,
}

/// Source map options.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceMapOptions {
    /// The input's source map, as a JSON string or object. The generated map is composed with
    /// it, so that it maps to the input's sources.
    #[serde(default)]
    pub content: Option<serde_json::Value>,
}

/// Output options.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutputOptions {
    /// Only `false` is supported: comments are never printed.
    #[serde(default)]
    pub comments: Option<serde_json::Value>,
}

/// The minified code and its source map.
#[derive(Debug, Serialize)]
pub struct MinifyOutput {
    pub code: String,
    /// The source map as JSON, if one was requested.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub map: Option<String>,
}

/// Minifies a whole JavaScript file.
pub fn minify(code: &str, options: &MinifyOptions) -> Result<MinifyOutput> {
    if let Some(comments) = &options.output.comments
        && *comments != serde_json::Value::Bool(false)
    {
        bail!("unsupported minify option `output.comments: {comments}`: only `false` is supported");
    }
    let source_type = match &options.module {
        None | Some(ModuleOption::Bool(false)) => SourceType::Script,
        Some(ModuleOption::Bool(true)) => SourceType::Module,
        Some(ModuleOption::Name(name)) if name == "unknown" => SourceType::Unambiguous,
        Some(ModuleOption::Name(name)) => bail!("unsupported minify option `module: {name:?}`"),
    };
    let minifier_options = minifier_options(options)?;
    let (source_map, input_map) = match &options.source_map {
        None | Some(BoolOr::Bool(false)) => (false, None),
        Some(BoolOr::Bool(true)) => (true, None),
        Some(BoolOr::Options(options)) => (true, options.content.as_ref()),
    };
    let input_map = input_map
        .map(|content| {
            let map = match content {
                serde_json::Value::String(json) => swc_sourcemap::decode_slice(json.as_bytes()),
                content => swc_sourcemap::decode_slice(&serde_json::to_vec(content)?),
            }
            .context("failed to parse the input source map")?;
            anyhow::Ok(match map {
                swc_sourcemap::DecodedMap::Regular(map) => map,
                swc_sourcemap::DecodedMap::Index(index) => index.flatten()?,
                swc_sourcemap::DecodedMap::Hermes(map) => (*map).clone(),
            })
        })
        .transpose()?;

    let allocator = Allocator::default();
    let parsed = Parser::init(
        &allocator,
        code,
        ParserOptions {
            source_type,
            // Comments are only needed for the optimizer annotations (`/*#__PURE__*/` and
            // `/*#__NOINLINE__*/`). They are never printed.
            comments: CommentMode::Annotations,
            preserve_parens: false,
            ..Default::default()
        },
        NoTokenParserConfig,
    )
    .parse();
    let errors = parsed
        .diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.severity == Severity::Error)
        .map(|diagnostic| {
            let (line, col) = line_col(code, diagnostic.span.start as usize);
            format!("{} at {}:{}", diagnostic.message, line + 1, col + 1)
        })
        .collect::<Vec<_>>();
    if !errors.is_empty() {
        bail!("failed to parse the input:\n{}", errors.join("\n"));
    }
    let mut ast = parsed.ast;

    Minifier::minify(&mut ast, minifier_options);

    let generated = generate(
        &ast,
        GeneratorOptions {
            minify: true,
            comments: Comments::none(),
            source_map_path: source_map.then(|| INPUT_NAME.into()),
            ..Default::default()
        },
    );
    let map = match (generated.map, input_map) {
        (None, _) => None,
        (Some(map), None) => Some(map.to_json_string(Some(code))),
        (Some(map), Some(mut input_map)) => {
            // The input map provides the sources, their content and the names.
            let map = swc_sourcemap::SourceMap::from_slice(map.to_json_string(None).as_bytes())?;
            input_map.adjust_mappings(&map);
            let mut json = Vec::new();
            input_map.to_writer(&mut json)?;
            Some(String::from_utf8(json)?)
        }
    };
    Ok(MinifyOutput {
        code: generated.code,
        map,
    })
}

/// Converts the options into the options of the SWC Next minifier.
fn minifier_options(options: &MinifyOptions) -> Result<MinifierOptions> {
    let compress = match BoolOr::into_options(options.compress.clone(), true) {
        None => None,
        Some(compress) => Some(SwcCompressOptions {
            target: COMPRESS_TARGET,
            inline: !matches!(
                compress.inline,
                Some(InlineOption::Bool(false) | InlineOption::Level(0))
            ),
            defines: compress
                .global_defs
                .into_iter()
                .map(|(name, value)| Ok((name.clone(), define_value(&name, value)?)))
                .collect::<Result<_>>()?,
            keep_class_names: compress.keep_classnames || options.keep_classnames,
            keep_fn_names: compress.keep_fnames || options.keep_fnames,
            drop_console: compress.drop_console,
            pure_funcs: compress.pure_funcs,
            top_level: compress.toplevel.or(options.toplevel).unwrap_or(false),
            ..Default::default()
        }),
    };
    let mangle =
        BoolOr::into_options(options.mangle.clone(), true).map(|mangle| SwcMangleOptions {
            char_freq: !mangle.disable_char_freq,
            keep_class_names: mangle.keep_class_names || options.keep_classnames,
            keep_fn_names: mangle.keep_fn_names || options.keep_fnames,
            reserved: mangle.reserved,
            top_level: mangle.top_level.or(options.toplevel).unwrap_or(false),
            ..Default::default()
        });
    Ok(MinifierOptions { compress, mangle })
}

/// Converts a value of `compress.global_defs`.
fn define_value(name: &str, value: serde_json::Value) -> Result<DefineValue> {
    if name.starts_with('@') {
        bail!(
            "unsupported minify option `compress.global_defs.{name}`: expressions are not \
             supported"
        );
    }
    Ok(match value {
        serde_json::Value::Null => DefineValue::Null,
        serde_json::Value::Bool(value) => DefineValue::Boolean(value),
        serde_json::Value::Number(value) => DefineValue::Number(
            value
                .as_f64()
                .with_context(|| format!("`compress.global_defs.{name}` is not a valid number"))?,
        ),
        serde_json::Value::String(value) => DefineValue::String(value),
        value => bail!(
            "unsupported minify option `compress.global_defs.{name}: {value}`: only null, \
             booleans, numbers and strings are supported"
        ),
    })
}

/// The 0-based line and column (in UTF-16 code units) of byte `offset` of `code`.
fn line_col(code: &str, offset: usize) -> (usize, usize) {
    let before = &code[..offset.min(code.len())];
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    (
        before.matches('\n').count(),
        before[line_start..].encode_utf16().count(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(json: &str) -> MinifyOptions {
        serde_json::from_str(json).unwrap()
    }

    /// The options the webpack minify plugin passes, see
    /// `packages/next/src/build/webpack/plugins/minify-webpack-plugin/src/index.ts`.
    fn plugin_options(no_mangling: bool, source_map: Option<&str>) -> MinifyOptions {
        let mangle = if no_mangling {
            "false".to_string()
        } else {
            r#"{ "reserved": ["AbortSignal"], "disableCharFreq": false }"#.to_string()
        };
        let source_map = source_map
            .map(|map| {
                format!(
                    r#""sourceMap": {{ "content": {} }},"#,
                    serde_json::to_string(map).unwrap()
                )
            })
            .unwrap_or_default();
        options(&format!(
            r#"{{
                {source_map}
                "compress": {{
                    "inline": 2,
                    "global_defs": {{ "process.env.__NEXT_PRIVATE_MINIMIZE_MACRO_FALSE": false }},
                    "keep_classnames": {no_mangling},
                    "keep_fnames": {no_mangling}
                }},
                "mangle": {mangle},
                "module": "unknown",
                "output": {{ "comments": false }}
            }}"#
        ))
    }

    #[test]
    fn plugin_options_minify() {
        let code = r#"
            /*! license */
            function outer(longName) {
                if (process.env.__NEXT_PRIVATE_MINIMIZE_MACRO_FALSE) { removed(); }
                const unused = /*#__PURE__*/ create();
                return function inner() { return longName + 1 };
            }
            window.outer = outer;
        "#;
        let out = minify(code, &plugin_options(false, None)).unwrap();
        assert!(!out.code.contains("removed"), "{}", out.code);
        assert!(!out.code.contains("create"), "{}", out.code);
        assert!(!out.code.contains("longName"), "{}", out.code);
        assert!(!out.code.contains("license"), "{}", out.code);
        assert!(out.map.is_none());

        let out = minify(code, &plugin_options(true, None)).unwrap();
        assert!(out.code.contains("longName"), "{}", out.code);
        assert!(out.code.contains("function inner"), "{}", out.code);
    }

    #[test]
    fn module_unknown_keeps_scripts_and_modules() {
        let options = plugin_options(false, None);
        let out = minify("var a = 1; with (b) { c(a) }", &options).unwrap();
        assert!(out.code.contains("with"), "{}", out.code);
        let out = minify("import a from 'a'; export const b = a + 1;", &options).unwrap();
        assert!(out.code.contains("export"), "{}", out.code);
    }

    #[test]
    fn source_map_is_composed_with_the_input_map() {
        // The input is `original.js` moved down by one line.
        let code = "\nwindow.first = 1;\nwindow.second(first);\n";
        let mut builder = swc_sourcemap::SourceMapBuilder::new(None);
        let id = builder.add_source("original.js".into());
        builder.set_source_contents(id, Some("original".into()));
        for (line, text) in code.lines().enumerate().skip(1) {
            for (col, _) in text.char_indices() {
                builder.add_raw(
                    line as u32,
                    col as u32,
                    line as u32 - 1,
                    col as u32,
                    Some(id),
                    None,
                    false,
                );
            }
        }
        let mut input_map = Vec::new();
        builder.into_sourcemap().to_writer(&mut input_map).unwrap();
        let input_map = String::from_utf8(input_map).unwrap();

        let out = minify(code, &plugin_options(false, Some(&input_map))).unwrap();
        let map = swc_sourcemap::SourceMap::from_slice(out.map.unwrap().as_bytes()).unwrap();
        assert_eq!(map.get_source(0).map(|s| &**s), Some("original.js"));
        assert_eq!(map.get_source_contents(0).map(|s| &**s), Some("original"));
        let col = out.code.find("second").unwrap() as u32;
        let token = map.lookup_token(0, col).unwrap();
        assert_eq!((token.get_src_line(), token.get_src_col()), (1, 7));
    }

    #[test]
    fn source_map_without_input_map_embeds_the_input() {
        let out = minify("window.a = 1 + 2;", &options(r#"{ "sourceMap": true }"#)).unwrap();
        let map = swc_sourcemap::SourceMap::from_slice(out.map.unwrap().as_bytes()).unwrap();
        assert_eq!(map.get_source(0).map(|s| &**s), Some(INPUT_NAME));
        assert_eq!(
            map.get_source_contents(0).map(|s| &**s),
            Some("window.a = 1 + 2;")
        );
    }

    #[test]
    fn unsupported_options_are_errors() {
        assert!(serde_json::from_str::<MinifyOptions>(r#"{ "ecma": 2020 }"#).is_err());
        assert!(minify("a", &options(r#"{ "output": { "comments": "some" } }"#)).is_err());
        assert!(
            minify(
                "a",
                &options(r#"{ "compress": { "global_defs": { "@a": "b()" } } }"#)
            )
            .is_err()
        );
    }

    #[test]
    fn parse_errors_have_a_location() {
        let error = minify("a;\nb c", &MinifyOptions::default()).unwrap_err();
        assert!(error.to_string().contains("2:"), "{error}");
    }
}
