//! JavaScript minification with the SWC Next minifier.
//!
//! The emitted code is parsed again, minified and printed. The code generator's source map maps
//! the minified code to the code that was parsed; it is composed with the source maps of the
//! input here, so that the result maps to the original sources.

use std::ops::Range;

use anyhow::{Context, Result, bail};
use swc_next_allocator::Allocator;
use swc_next_ecma_ast::{
    ArrowFunctionBodyData, AssignmentExpression, Ast, AstCtx, ExprData, GetSpan, Severity,
    SourceType, Span, StmtData,
};
use swc_next_ecma_codegen::{Comments, Options as GeneratorOptions, generate};
use swc_next_ecma_minifier::{
    CompressOptions as SwcCompressOptions, MangleOptions as SwcMangleOptions, Minifier,
    MinifierOptions,
};
use swc_next_ecma_parser::{CommentMode, NoTokenParserConfig, Options as ParserOptions, Parser};
use swc_sourcemap::RawToken;
use tracing::instrument;
use turbo_tasks_fs::rope::Rope;
use turbopack_core::{
    code_builder::{Code, CodeBuilder},
    source_map::{SourceMaps, structured::StructuredSourceMap},
};

use crate::emit_options::MinifyOptions;

/// Minify a whole program, typically a finished chunk.
#[instrument(level = "info", name = "minify ecmascript code", skip_all)]
pub fn minify(code: Code, emit_source_maps: bool, minify_options: &MinifyOptions) -> Result<Code> {
    // Pass None for the debug ID so we don't needlessly compute it for the pre-minified content, it
    // will be added by the Code object returned from this function
    let original_maps = code.source_maps()?;
    let source_maps = code.has_source_map();
    anyhow::ensure!(
        !source_maps || original_maps != SourceMaps::None,
        "Cannot minify code with incompatible source map variants"
    );
    let generate_debug_id = code.should_generate_debug_id();
    let sources_content_donors = code.structured_section_maps().cloned().collect::<Vec<_>>();
    let source_code = code.source_code().to_str()?;
    minify_source(
        &source_code,
        original_maps,
        sources_content_donors.iter(),
        emit_source_maps,
        generate_debug_id,
        minify_options,
        MinifyTarget::Program,
    )
}

/// Minifies a single chunk item: one module factory expression, optionally preceded by the
/// additional module ids of a merged module (`id2, id3, <factory>`). The ids are emitted
/// unchanged and only the factory is minified, so the result can be placed in a chunk as is.
///
/// A strict factory keeps its `"use strict"` directive. If it survives minification (the
/// compressor may drop it where it provably makes no difference), its position is recorded on
/// the returned [`Code`], so that a chunk placing the factory in a strict context anyway can
/// remove it again, see [`CodeBuilder::push_code_without_strict_directive`].
#[instrument(level = "info", name = "minify chunk item", skip_all)]
pub fn minify_chunk_item(
    code: &Code,
    emit_source_maps: bool,
    minify_options: &MinifyOptions,
) -> Result<Code> {
    let original_maps = code.source_maps()?;
    let source_maps = code.has_source_map();
    anyhow::ensure!(
        !source_maps || original_maps != SourceMaps::None,
        "Cannot minify code with incompatible source map variants"
    );
    let generate_debug_id = code.should_generate_debug_id();
    let source_code = code.source_code().to_str()?;
    minify_source(
        &source_code,
        original_maps,
        code.structured_section_maps(),
        emit_source_maps,
        generate_debug_id,
        minify_options,
        MinifyTarget::ChunkItem,
    )
}

/// What [`minify_source`] is minifying. Everything except preparing the input and extracting the
/// output is shared between the two.
#[derive(Clone, Copy)]
enum MinifyTarget {
    /// A whole program whose top-level statements are side-effectful and are kept.
    Program,
    /// A single chunk item: a module factory expression, optionally preceded by the additional
    /// module ids of a merged (scope hoisted) module, i.e. `id2, id3, <factory>`.
    ///
    /// On its own the factory is an unused expression the compressor would discard, so it is
    /// minified as the right-hand side of a synthetic `CHUNK_ITEM_SENTINEL = (<item>);`
    /// assignment, which is stripped again from the printed code. The wrapper's head is on a line
    /// of its own, so it moves the item down by one line but keeps its columns, and the
    /// code generator's source map only needs a line offset to map into the item. The leading ids
    /// are split off before minification (as part of a sequence expression the compressor would
    /// drop them as side-effect free) and re-emitted unchanged in front of the minified factory.
    ChunkItem,
}

/// Name the chunk item expression is assigned to while it is minified. It is never emitted. An
/// undeclared global is used because the mangler leaves unresolved names alone.
const CHUNK_ITEM_SENTINEL: &str = "__TURBOPACK_CHUNK_ITEM__";

const LOST_SENTINEL: &str = "chunk item minification lost its sentinel assignment; the compressor \
                             rewrote the wrapper unexpectedly";

/// Converts Turbopack's minify options into the options of the SWC Next minifier.
fn minifier_options(options: &MinifyOptions) -> MinifierOptions {
    MinifierOptions {
        compress: options
            .compress
            .as_ref()
            .map(|compress| SwcCompressOptions {
                target: compress.target,
                keep_class_names: compress.keep_class_names,
                keep_fn_names: compress.keep_fn_names,
                ..Default::default()
            }),
        mangle: options.mangle.as_ref().map(|mangle| SwcMangleOptions {
            char_freq: mangle.char_freq,
            reserved: mangle
                .reserved
                .iter()
                .map(|name| name.to_string())
                .collect(),
            ..Default::default()
        }),
    }
}

/// `sources_content_donors` are the structured maps that `original_maps` were serialized from.
/// The maps of the minified code share their `sourcesContent` instead of copying it, see
/// [`StructuredSourceMap::share_sources_content_from`].
fn minify_source<'a>(
    source_code: &str,
    original_maps: SourceMaps<Rope>,
    sources_content_donors: impl Iterator<Item = &'a StructuredSourceMap> + Clone,
    emit_source_maps: bool,
    generate_debug_id: bool,
    minify_options: &MinifyOptions,
    target: MinifyTarget,
) -> Result<Code> {
    let source_maps = !matches!(original_maps, SourceMaps::None);

    let wrapped;
    let (input, source_type, line_offset) = match target {
        // `Unambiguous` parses a program with module syntax as a module, like the SWC parser's
        // `parse_program` did.
        MinifyTarget::Program => (source_code, SourceType::Unambiguous, 0),
        MinifyTarget::ChunkItem => {
            // The wrapper's head ends with a line break, see `MinifyTarget::ChunkItem`. Its tail
            // starts with one, so that a trailing line comment of the item doesn't comment it
            // out.
            wrapped = format!("{CHUNK_ITEM_SENTINEL}=(\n{source_code}\n);");
            (&*wrapped, SourceType::Script, 1)
        }
    };

    let allocator = Allocator::default();
    let parsed = Parser::init(
        &allocator,
        input,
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
    if parsed
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.severity == Severity::Error)
    {
        let messages = parsed
            .diagnostics
            .iter()
            .map(|diagnostic| {
                let line = input[..diagnostic.span.start as usize]
                    .matches('\n')
                    .count();
                format!(
                    "{} (line {})",
                    diagnostic.message,
                    (line + 1).saturating_sub(line_offset)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        bail!("failed to parse source code: {messages}\n{source_code}")
    }
    let mut ast = parsed.ast;

    // Code emitted verbatim in front of a chunk item's factory (its additional module ids).
    let item_prefix = match target {
        MinifyTarget::Program => Vec::new(),
        MinifyTarget::ChunkItem => split_off_additional_ids(&mut ast)
            .context("unexpected chunk item wrapper")?
            .into_iter()
            .map(|span| &input[span.start as usize..span.end as usize])
            .collect(),
    };

    Minifier::minify(&mut ast, minifier_options(minify_options));

    let has_directive = match target {
        MinifyTarget::Program => false,
        MinifyTarget::ChunkItem => factory_starts_with_use_strict(&ast).context(LOST_SENTINEL)?,
    };

    let generated = generate(
        &ast,
        GeneratorOptions {
            minify: true,
            comments: Comments::none(),
            // The path only names the single source of the map, which is replaced by the
            // sources of the input's map when the maps are composed.
            source_map_path: source_maps.then(|| "input.js".into()),
            ..Default::default()
        },
    );
    let code = generated.code;

    // The byte range of the printed code that is emitted: all of it for a program, the factory
    // for a chunk item.
    let range = match target {
        MinifyTarget::Program => 0..code.len(),
        MinifyTarget::ChunkItem => {
            let start = CHUNK_ITEM_SENTINEL.len() + 1;
            if code
                .get(..start)
                .and_then(|head| head.strip_prefix(CHUNK_ITEM_SENTINEL))
                != Some("=")
            {
                bail!(LOST_SENTINEL);
            }
            start..code.strip_suffix(';').unwrap_or(&code).len()
        }
    };
    let src = &code[range.clone()];
    let strict_directive = if has_directive {
        find_leading_use_strict(src)
    } else {
        None
    };

    let minified_map = generated
        .map
        .map(|map| {
            // Only the code after the directive is mapped, see below.
            let mapped_start = range.start + strict_directive.as_ref().map_or(0, |d| d.end);
            section_map(
                &map.to_json_string(None),
                &code,
                mapped_start..range.end,
                line_offset as u32,
            )
        })
        .transpose()?;
    let mut maps = original_maps.try_map(|original_map| {
        let mut map = compose_source_map(
            &original_map,
            minified_map
                .clone()
                .context("the code generator emitted no source map")?,
        )?;
        map.share_sources_content_from(sources_content_donors.clone());
        anyhow::Ok(map)
    })?;
    if emit_source_maps && matches!(maps, SourceMaps::None) {
        maps = SourceMaps::Shared(StructuredSourceMap::from_swc_map(
            swc_sourcemap::SourceMapBuilder::new(None).into_sourcemap(),
        )?);
    }

    let mut builder = CodeBuilder::new(generate_debug_id, maps.generation_options());
    if !item_prefix.is_empty() {
        builder.push_source(
            &format!("{},", item_prefix.join(",")).into(),
            SourceMaps::<Rope>::None,
        )?;
    }
    match strict_directive {
        None => builder.push_source(&src.to_string().into(), maps)?,
        Some(directive) => {
            // The directive becomes its own unmapped section, so that a chunk can remove it
            // without rewriting any source map. The code in front of it is the factory's
            // synthetic head (`function(e){` or `e=>{`, unmapped in the unminified factory as
            // well), so it is emitted unmapped too. The mappings of the body move into a section
            // starting right after the directive.
            builder.push_source(
                &src[..directive.start].to_string().into(),
                SourceMaps::<Rope>::None,
            )?;
            builder.push_strict_directive();
            builder.push_source(&src[directive.end..].to_string().into(), maps)?;
        }
    }
    Ok(builder.build())
}

/// The synthetic `CHUNK_ITEM_SENTINEL = <item>` assignment of a chunk item being minified, see
/// [`MinifyTarget::ChunkItem`].
fn sentinel_assignment<B>(ast: &Ast<'_, B>) -> Option<AssignmentExpression<B>> {
    let body = ast.root_program().body(ast);
    if body.len() != 1 {
        return None;
    }
    let StmtData::ExpressionStatement(statement) =
        ast.stmt_data(ast.get_node_in_sub_range(body.first()?))
    else {
        return None;
    };
    let ExprData::AssignmentExpression(assignment) = ast.expr_data(statement.expression(ast))
    else {
        return None;
    };
    Some(assignment)
}

/// Splits the additional module ids off the front of a parsed chunk item, so that only its
/// factory is minified. Returns the spans of the ids in the parsed source.
fn split_off_additional_ids(ast: &mut AstCtx<'_>) -> Option<Vec<Span>> {
    ast.with_mut(|ast| {
        let assignment = sentinel_assignment(ast)?;
        let ExprData::SequenceExpression(sequence) = ast.expr_data(assignment.right(ast)) else {
            return Some(Vec::new());
        };
        let expressions = sequence.expressions(ast);
        let factory = ast.get_node_in_sub_range(expressions.last()?);
        let ids = expressions
            .iter()
            .take(expressions.len() - 1)
            .map(|id| ast.get_node_in_sub_range(id).span(ast))
            .collect();
        assignment.set_right(ast, factory);
        Some(ids)
    })
}

/// Whether the minified factory's body starts with a `"use strict"` directive. `None` if the
/// sentinel assignment is gone.
fn factory_starts_with_use_strict(ast: &AstCtx<'_>) -> Option<bool> {
    ast.with(|ast| {
        let factory = sentinel_assignment(ast)?.right(ast);
        let body = match ast.expr_data(factory) {
            ExprData::Function(function) => function.body(ast),
            ExprData::ArrowFunctionExpression(arrow) => {
                match ast.arrow_function_body_data(arrow.body(ast)) {
                    ArrowFunctionBodyData::FunctionBody(body) => body,
                    ArrowFunctionBodyData::Expr(_) => return Some(false),
                }
            }
            _ => return Some(false),
        };
        Some(body.directives(ast).first().is_some_and(|directive| {
            let directive = ast.get_node_in_sub_range(directive);
            ast.get_utf8(directive.value(ast)) == "use strict"
        }))
    })
}

/// Finds the `"use strict"` directive (with its `;`, if any) that starts the body of the printed
/// factory `src`. Only called once the AST showed that the body starts with one.
///
/// The parameters of a module factory are plain identifiers, so the first `{` opens the body.
fn find_leading_use_strict(src: &str) -> Option<Range<usize>> {
    let start = src.find('{')? + 1;
    let rest = &src[start..];
    let len = ["\"use strict\"", "'use strict'"]
        .into_iter()
        .find(|directive| rest.starts_with(directive))?
        .len();
    let len = if rest[len..].starts_with(';') {
        len + 1
    } else {
        len
    };
    Some(start..start + len)
}

/// The generated line and column (in UTF-16 code units) of byte `offset` of `code`.
fn line_col(code: &str, offset: usize) -> (u32, u32) {
    let before = &code[..offset];
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    let line = before.matches('\n').count() as u32;
    let col = before[line_start..].encode_utf16().count() as u32;
    (line, col)
}

/// Decodes the code generator's source map `map` of `code`, and keeps the mappings of the
/// generated code in byte range `section`, relative to the start of the section. The original
/// lines move up by `line_offset` (the lines of a synthetic wrapper in front of the input), and
/// mappings into those lines are dropped.
///
/// Only the positions are kept: the result is used to adjust the input's own source maps, which
/// provide the sources and names.
fn section_map(
    map: &str,
    code: &str,
    section: Range<usize>,
    line_offset: u32,
) -> Result<swc_sourcemap::SourceMap> {
    let map = swc_sourcemap::SourceMap::from_slice(map.as_bytes())?;
    let start = line_col(code, section.start);
    let end = line_col(code, section.end);
    let tokens = map
        .tokens()
        .map(|token| token.get_raw_token())
        .filter(|token| {
            let dst = (token.dst_line, token.dst_col);
            start <= dst && dst < end && token.src_line >= line_offset
        })
        .map(|token| RawToken {
            dst_line: token.dst_line - start.0,
            dst_col: if token.dst_line == start.0 {
                token.dst_col - start.1
            } else {
                token.dst_col
            },
            src_line: token.src_line - line_offset,
            name_id: !0,
            ..token
        })
        .collect();
    Ok(swc_sourcemap::SourceMap::new(
        None,
        tokens,
        Vec::new(),
        vec!["input.js".into()],
        None,
    ))
}

/// Composes `original_map` (mapping the minifier's input to the original sources) with
/// `minified_map` (mapping the minified code to the minifier's input).
fn compose_source_map(
    original_map: &Rope,
    minified_map: swc_sourcemap::SourceMap,
) -> Result<StructuredSourceMap> {
    let bytes = original_map.to_bytes();
    let mut map = swc_sourcemap::lazy::decode(&bytes)?.into_source_map()?;
    map.adjust_mappings(minified_map);
    let map = map.into_raw_sourcemap();
    // The fallback covers raw maps with fields the structured form does not know.
    StructuredSourceMap::from_serialize(&map)
        .or_else(|_| StructuredSourceMap::from_json_slice(&serde_json::to_vec(&map)?))
}

#[cfg(test)]
mod tests {
    use swc_sourcemap::{DecodedMap, SourceMapBuilder};
    use turbopack_core::{
        code_builder::{CodeBuilder, STRICT_DIRECTIVE},
        source_map::{SourceMap, SourceMapGenerationOptions, SourceMapType},
    };

    use super::*;
    use crate::emit_options::EcmascriptEmitOptions;

    fn optimal_size() -> MinifyOptions {
        EcmascriptEmitOptions::builder()
            .preset_minify_optimal_size()
            .build()
            .standalone_minify_options
            .unwrap()
    }

    fn deterministic() -> MinifyOptions {
        EcmascriptEmitOptions::builder()
            .preset_minify_deterministic()
            .build()
            .standalone_minify_options
            .unwrap()
    }

    fn no_mangle() -> MinifyOptions {
        EcmascriptEmitOptions::builder()
            .preset_minify_no_mangle()
            .build()
            .standalone_minify_options
            .unwrap()
    }

    const BOTH: SourceMapGenerationOptions = SourceMapGenerationOptions {
        full: true,
        shallow: true,
        shallow_sources_content: true,
    };

    fn code(src: &str) -> Code {
        let mut builder = CodeBuilder::new(false, SourceMapGenerationOptions::NONE);
        builder
            .push_source(&src.to_string().into(), SourceMaps::<Rope>::None)
            .unwrap();
        builder.build()
    }

    fn minify_item(src: &str, options: &MinifyOptions) -> String {
        let out = minify_chunk_item(&code(src), false, options).unwrap();
        out.source_code().to_str().unwrap().into_owned()
    }

    /// The minified code and the text of its recorded strict directive.
    fn minify_strict(src: &str) -> (Code, String, Option<String>) {
        let out = minify_chunk_item(&code(src), false, &deterministic()).unwrap();
        let text = out.source_code().to_str().unwrap().into_owned();
        let directive = out.strict_directive().map(|range| {
            // The directive starts the factory body.
            assert_eq!(&text[range.start - 1..range.start], "{", "{text}");
            text[range].to_string()
        });
        (out, text, directive)
    }

    fn compose_text(factory: &Code, without_directive: bool) -> String {
        let mut code = CodeBuilder::new(false, factory.source_map_generation_options());
        code += "[1,";
        if without_directive {
            code.push_code_without_strict_directive(factory).unwrap();
        } else {
            code.push_code(factory).unwrap();
        }
        code += "]";
        code.build().source_code().to_str().unwrap().into_owned()
    }

    #[test]
    fn function_factory_stays_an_expression() {
        let out = minify_item(
            r#"function (__turbopack_context__) {
                const value = 1 + 2;
                __turbopack_context__.v(value);
            }"#,
            &optimal_size(),
        );
        assert!(!out.contains(CHUNK_ITEM_SENTINEL), "{out}");
        assert!(out.starts_with("function("), "{out}");
    }

    #[test]
    fn source_map_is_generated() {
        let mut builder = CodeBuilder::new(false, SourceMapGenerationOptions::NONE);
        builder
            .push_source(
                &"function (ctx) { const value = 1; ctx.v(value); }"
                    .to_string()
                    .into(),
                SourceMaps::<Rope>::None,
            )
            .unwrap();
        let out = minify_chunk_item(&builder.build(), true, &optimal_size()).unwrap();
        assert!(out.has_source_map());
        assert!(
            !out.source_code()
                .to_str()
                .unwrap()
                .contains(CHUNK_ITEM_SENTINEL)
        );
    }

    #[test]
    fn strict_directive_is_kept_and_recorded() {
        for src in [
            r#"function (e) { "use strict"; e.v(1); }"#,
            r#"((e) => { "use strict"; e.v(1); })"#,
            // The ids in front of a merged module's factory are not mistaken for its body.
            r#""{\"use strict\";", ((e) => { "use strict"; e.v(1); })"#,
        ] {
            let (_, text, directive) = minify_strict(src);
            assert_eq!(directive.as_deref(), Some(STRICT_DIRECTIVE), "{text}");
        }
    }

    #[test]
    fn missing_strict_directive_is_not_recorded() {
        // No directive at all, a directive-like string that is not the first statement, and one
        // only in the ids in front of the factory.
        for src in [
            r#"((e) => { e.v(1); })"#,
            r#"((e) => { e.v(1); "use strict"; e.w(2); })"#,
            r#""{\"use strict\";", ((e) => { e.v(1); })"#,
        ] {
            let (factory, text, directive) = minify_strict(src);
            assert_eq!(directive, None, "{text}");
            assert_eq!(compose_text(&factory, true), compose_text(&factory, false));
        }
        // The compressor may drop a directive that makes no difference. Whether it does or not,
        // only a directive that is still there is recorded.
        let (factory, text, directive) = minify_strict(r#"((e) => { "use strict"; return 2; })"#);
        assert_eq!(
            directive.is_some(),
            text.contains("{\"use strict\""),
            "{text}"
        );
        if directive.is_none() {
            assert_eq!(compose_text(&factory, true), compose_text(&factory, false));
        }
    }

    /// `(generated line, generated column, original line, original column)` of every token
    /// mapped to an original source.
    fn tokens(code: &Code) -> Vec<(u32, u32, u32, u32)> {
        let map = match swc_sourcemap::decode_slice(
            &code
                .generate_source_map_ref(None, SourceMapType::Full)
                .unwrap()
                .to_bytes(),
        )
        .unwrap()
        {
            DecodedMap::Regular(map) => map,
            DecodedMap::Index(index) => index.flatten().unwrap(),
            DecodedMap::Hermes(_) => unreachable!(),
        };
        map.tokens()
            .filter(|token| token.has_source())
            .map(|token| {
                (
                    token.get_dst_line(),
                    token.get_dst_col(),
                    token.get_src_line(),
                    token.get_src_col(),
                )
            })
            .collect()
    }

    #[test]
    fn removing_strict_directive_keeps_source_map() {
        // A strict factory whose code maps line by line to `a.js`.
        let src = "((e) => {\n\"use strict\";\ne.v(first);\ne.w(second);\n})";
        let mut map = SourceMapBuilder::new(None);
        let id = map.add_source("a.js".into());
        map.set_source_contents(id, Some(src.to_string().into()));
        for (line, text) in src.lines().enumerate() {
            for (col, _) in text.char_indices() {
                map.add_raw(
                    line as u32,
                    col as u32,
                    line as u32,
                    col as u32,
                    Some(id),
                    None,
                    false,
                );
            }
        }
        let mut map_bytes = Vec::new();
        map.into_sourcemap().to_writer(&mut map_bytes).unwrap();
        let mut builder = CodeBuilder::new(false, BOTH);
        builder
            .push_source(
                &src.to_string().into(),
                SourceMaps::Shared(Rope::from(map_bytes)),
            )
            .unwrap();
        let factory = minify_chunk_item(&builder.build(), true, &deterministic()).unwrap();
        assert!(factory.strict_directive().is_some());

        let compose = |without_directive: bool| {
            let mut code = CodeBuilder::new(false, factory.source_map_generation_options());
            code += "[1,";
            if without_directive {
                code.push_code_without_strict_directive(&factory).unwrap();
            } else {
                code.push_code(&factory).unwrap();
            }
            code += "]";
            code.build()
        };
        let without = compose(true);
        let text = without.source_code().to_str().unwrap().into_owned();
        assert!(!text.contains("use strict"), "{text}");

        // Minified, the directive shares its line with the body, so removing it moves the body
        // left by its length and keeps every original position.
        let directive_start = factory.strict_directive().unwrap().start + "[1,".len();
        let expected = tokens(&compose(false))
            .into_iter()
            .filter(|&(_, col, ..)| col as usize >= directive_start + STRICT_DIRECTIVE.len())
            .map(|(line, col, src_line, src_col)| {
                (line, col - STRICT_DIRECTIVE.len() as u32, src_line, src_col)
            })
            .collect::<Vec<_>>();
        let actual = tokens(&without)
            .into_iter()
            .filter(|&(_, col, ..)| col as usize >= directive_start)
            .collect::<Vec<_>>();
        assert!(!expected.is_empty());
        assert_eq!(actual, expected);
        // Independent of the version with the directive, the global names are still mapped to
        // where they are in `a.js`.
        for (name, original) in [("first", (2, 4)), ("second", (3, 4))] {
            let generated = text.find(name).unwrap() as u32;
            assert!(
                actual.iter().any(|&(line, col, src_line, src_col)| {
                    line == 0 && col == generated && (src_line, src_col) == original
                }),
                "{name} at {generated} is not mapped to {original:?}: {actual:?}"
            );
        }
    }

    #[test]
    fn merged_module_keeps_source_map() {
        // The additional ids are on lines of their own in front of the factory, as
        // `module_factory` emits them, and are not mapped.
        let src = "1, \n\"other\", \n((e) => {\ne.v(first);\n  e.w(second);\n})";
        let mut map = SourceMapBuilder::new(None);
        let id = map.add_source("a.js".into());
        for (line, text) in src.lines().enumerate().skip(2) {
            for (col, _) in text.char_indices() {
                map.add_raw(
                    line as u32,
                    col as u32,
                    line as u32,
                    col as u32,
                    Some(id),
                    None,
                    false,
                );
            }
        }
        let mut map_bytes = Vec::new();
        map.into_sourcemap().to_writer(&mut map_bytes).unwrap();
        let mut builder = CodeBuilder::new(false, BOTH);
        builder
            .push_source(
                &src.to_string().into(),
                SourceMaps::Shared(Rope::from(map_bytes)),
            )
            .unwrap();
        let out = minify_chunk_item(&builder.build(), true, &optimal_size()).unwrap();
        let text = out.source_code().to_str().unwrap().into_owned();
        assert!(text.starts_with("1,\"other\","), "{text}");
        let tokens = tokens(&out);
        for (name, original) in [("first", (3, 4)), ("second", (4, 6))] {
            let generated = text.find(name).unwrap() as u32;
            assert!(
                tokens.iter().any(|&(line, col, src_line, src_col)| {
                    line == 0 && col == generated && (src_line, src_col) == original
                }),
                "{name} at {generated} is not mapped to {original:?}: {tokens:?}"
            );
        }
        // Nothing maps into the ids.
        assert!(
            tokens.iter().all(|&(_, _, src_line, _)| src_line >= 2),
            "{tokens:?}"
        );
    }

    #[test]
    fn additional_module_ids_are_kept() {
        // Merged (scope hoisted) modules prefix their factory with their additional ids.
        let out = minify_item(
            "85296, \"other id\", (__turbopack_context__) => {\n__turbopack_context__.v(1 + 2);\n}",
            &optimal_size(),
        );
        assert!(out.starts_with("85296,\"other id\","), "{out}");
        assert!(!out.contains(CHUNK_ITEM_SENTINEL), "{out}");
    }

    #[test]
    fn pure_annotations_are_respected() {
        let out = minify_item(
            "(__turbopack_context__) => {\nconst unused = /*#__PURE__*/ create();\n             \
             const kept = create();\n__turbopack_context__.v(1);\n}",
            &optimal_size(),
        );
        assert_eq!(out.matches("create()").count(), 1, "{out}");
        assert!(!out.contains("PURE"), "{out}");
    }

    #[test]
    fn compress_target_limits_introduced_syntax() {
        let src = "(e) => {\nconst a = e.x(), b = e.y();\ne.v(function () { return a + b; \
                   });\ne.w(a, b);\n}";
        let minify_for = |target| {
            let options = EcmascriptEmitOptions::builder()
                .preset_minify_optimal_size()
                .compress_target(target)
                .build()
                .chunk_item_minify_options
                .unwrap();
            minify_item(src, &options)
        };
        // ES5 output adds no ES2015 syntax; `const` of the input stays.
        let es5 = minify_for(5);
        assert!(es5.contains("const "), "{es5}");
        assert!(!es5.contains("let "), "{es5}");
        // With ES2015 the compressor may shorten `const` to `let`.
        let es2015 = minify_for(2015);
        assert!(es2015.contains("let "), "{es2015}");
        assert!(!es2015.contains("const "), "{es2015}");
    }

    #[test]
    fn whole_program_still_keeps_statements() {
        let out = minify(
            code("globalThis.TURBOPACK = [1, function () { return 2 }];"),
            false,
            &optimal_size(),
        )
        .unwrap();
        let out = out.source_code().to_str().unwrap().into_owned();
        assert!(out.contains("globalThis.TURBOPACK"), "{out}");
    }
    #[test]
    fn preserves_shared_maps() -> anyhow::Result<()> {
        let mut code = CodeBuilder::new(false, BOTH);
        code.push_source(
            &Rope::from("console.log(1);"),
            SourceMaps::Shared(SourceMap::empty_rope()),
        )
        .unwrap();
        let minified = minify(code.build(), false, &no_mangle())?;
        assert!(matches!(minified.source_maps()?, SourceMaps::Shared(_)));
        Ok(())
    }
}
