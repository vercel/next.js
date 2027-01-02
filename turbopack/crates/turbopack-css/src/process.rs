use std::{
    borrow::Cow,
    sync::{Arc, RwLock},
};

use anyhow::{Result, bail};
use async_trait::async_trait;
use lightningcss::{
    css_modules::{CssModuleExport, Pattern, Segment},
    stylesheet::{
        MinifyOptions, ParserFlags, ParserOptions, PrinterOptions, StyleSheet, ToCssResult,
    },
    targets::{Browsers, Features, Targets},
    traits::ToCss,
    values::url::Url,
    visit_types,
    visitor::Visit,
};
use rustc_hash::FxHashMap;
use smallvec::smallvec;
use swc_core::base::sourcemap::SourceMapBuilder;
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{FxIndexMap, ResolvedVc, TryFlatJoinIterExt, ValueToString, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_core::{
    SOURCE_URL_PROTOCOL,
    asset::{Asset, AssetContent},
    chunk::ChunkingContext,
    environment::Environment,
    issue::{
        AdditionalIssueSource, Issue, IssueExt, IssueSeverity, IssueSource, IssueStage,
        StyledString,
    },
    reference::ModuleReferences,
    reference_type::ImportContext,
    resolve::origin::ResolveOrigin,
    source::Source,
    source_map::{
        SourceMapGenerationOptions, SourceMaps, structured::StructuredSourceMap,
        utils::add_default_ignore_list,
    },
    source_pos::SourcePos,
};

use crate::{
    CssModuleType, LightningCssFeatureFlags,
    lifetime_util::stylesheet_into_static,
    references::{
        analyze_references,
        url::{UrlAssetReference, replace_url_references, resolve_url_reference},
    },
};

pub type CssOutput = (ToCssResult, SourceMaps<StructuredSourceMap>);

#[turbo_tasks::value(transparent)]
struct LightningCssTargets(
    #[turbo_tasks(unsafe_ignore)]
    #[bincode(with_serde)]
    pub Targets,
);

/// Resolves a comma-separated browserslist query into LightningCSS browser
/// targets using the workspace `browserslist-rs` crate (matching
/// `lightningcss::targets::Browsers::from_browserslist_with_config`).
fn browsers_from_browserslist(query: &str) -> Result<Option<Browsers>> {
    let distribs = browserslist::resolve(
        query.split(','),
        &browserslist::Opts {
            ignore_unknown_versions: true,
            ..Default::default()
        },
    )?;

    let mut browsers = Browsers::default();
    let mut has_any = false;
    for distrib in distribs {
        macro_rules! browser {
            ($browser:ident) => {{
                if let Some(v) = parse_browserslist_version(distrib.version()) {
                    if browsers.$browser.is_none_or(|cur| v < cur) {
                        browsers.$browser = Some(v);
                        has_any = true;
                    }
                }
            }};
        }

        match distrib.name() {
            "android" => browser!(android),
            "chrome" | "and_chr" => browser!(chrome),
            "edge" => browser!(edge),
            "firefox" | "and_ff" => browser!(firefox),
            "ie" => browser!(ie),
            "ios_saf" => browser!(ios_saf),
            "opera" | "op_mob" => browser!(opera),
            "safari" => browser!(safari),
            "samsung" => browser!(samsung),
            _ => {}
        }
    }

    Ok(has_any.then_some(browsers))
}

fn parse_browserslist_version(version: &str) -> Option<u32> {
    let version = version.split('-').next()?;
    let mut parts = version.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts
        .next()
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(0);
    Some(((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff))
}

/// Returns the LightningCSS targets for the given browserslist query.
///
/// `extra_include` / `extra_exclude` are raw `Features` bitmasks from user
/// config (`experimental.lightningCssFeatures`). They are OR-ed into (or masked
/// from) the default feature set (`Nesting | MediaRangeSyntax`).
#[turbo_tasks::function]
async fn get_lightningcss_browser_targets(
    environment: Option<ResolvedVc<Environment>>,
    handle_nesting: bool,
    feature_flags: LightningCssFeatureFlags,
) -> Result<Vc<LightningCssTargets>> {
    match environment {
        Some(environment) => {
            let browserslist_query = environment.browserslist_query().owned().await?;
            let browserslist_browsers = browsers_from_browserslist(&browserslist_query)?;

            let mut include = Features::MediaRangeSyntax;
            if handle_nesting {
                include |= Features::Nesting;
            }
            include |= Features::from_bits_truncate(feature_flags.include);
            let exclude = Features::from_bits_truncate(feature_flags.exclude);
            include &= !exclude;

            Ok(Vc::cell(Targets {
                browsers: browserslist_browsers,
                include,
                exclude,
            }))
        }
        // Default when empty environment is passed.
        None => Ok(Vc::cell(Default::default())),
    }
}

async fn stylesheet_to_css(
    ss: &StyleSheet<'_>,
    code: &str,
    minify: bool,
    generation: SourceMapGenerationOptions,
    handle_nesting: bool,
    mut origin_source_map: Option<parcel_sourcemap::SourceMap>,
    environment: Option<ResolvedVc<Environment>>,
    feature_flags: LightningCssFeatureFlags,
) -> Result<CssOutput> {
    let mut srcmap = if generation.should_generate_any_source_maps() {
        Some(parcel_sourcemap::SourceMap::new(""))
    } else {
        None
    };

    let targets = *get_lightningcss_browser_targets(
        environment.as_deref().copied(),
        handle_nesting,
        feature_flags,
    )
    .await?;

    let result = ss.to_css(PrinterOptions {
        minify,
        source_map: srcmap.as_mut(),
        targets,
        analyze_dependencies: None,
        ..Default::default()
    })?;

    let shared_source_map = generation.full && generation.shallow && origin_source_map.is_none();
    let shallow_source_map = if generation.shallow {
        let mut shallow_map = if generation.full && !shared_source_map {
            srcmap.as_ref().unwrap().clone()
        } else {
            srcmap.take().unwrap()
        };
        let map = &mut shallow_map;
        map.add_sources(ss.sources.clone());
        if generation.shallow_sources_content || shared_source_map {
            map.set_source_content(0, code)?;
        }
        Some(generate_css_source_map(map)?)
    } else {
        None
    };

    let source_map = if generation.full && !shared_source_map {
        let map = srcmap.as_mut().unwrap();
        debug_assert_eq!(ss.sources.len(), 1);
        if let Some(origin_source_map) = origin_source_map.as_mut() {
            let _ = map.extends(origin_source_map);
        } else {
            map.add_sources(ss.sources.clone());
            map.set_source_content(0, code)?;
        }
        Some(generate_css_source_map(map)?)
    } else {
        None
    };

    let source_maps = if shared_source_map {
        let map = shallow_source_map.unwrap();
        if generation.shallow_sources_content {
            SourceMaps::Shared(map)
        } else {
            SourceMaps::new(Some(map.clone()), Some(map.without_sources_content()))
        }
    } else {
        SourceMaps::new(source_map, shallow_source_map)
    };
    Ok((result, source_maps))
}

/// Multiple [ModuleReference]s
#[turbo_tasks::value(transparent)]
pub struct UnresolvedUrlReferences(pub Vec<(RcStr, ResolvedVc<UrlAssetReference>)>);

#[turbo_tasks::value(shared, serialization = "skip", eq = "manual", cell = "new")]
#[allow(clippy::large_enum_variant)] // This is a turbo-tasks value
pub enum ParseCssResult {
    Ok {
        code: ResolvedVc<FileContent>,
        #[turbo_tasks(unsafe_ignore)]
        stylesheet: StyleSheet<'static>,

        references: ResolvedVc<ModuleReferences>,

        url_references: ResolvedVc<UnresolvedUrlReferences>,
        #[turbo_tasks(unsafe_ignore)]
        options: ParserOptions<'static>,
    },
    Unparsable,
    NotFound,
}

#[turbo_tasks::value(shared, serialization = "skip", eq = "manual", cell = "new")]
pub enum CssWithPlaceholderResult {
    Ok {
        parse_result: ResolvedVc<ParseCssResult>,

        references: ResolvedVc<ModuleReferences>,

        url_references: ResolvedVc<UnresolvedUrlReferences>,
        #[turbo_tasks(unsafe_ignore)]
        exports: Option<FxIndexMap<String, CssModuleExport>>,
        #[turbo_tasks(unsafe_ignore)]
        placeholders: FxHashMap<String, Url<'static>>,
    },
    Unparsable,
    NotFound,
}

#[turbo_tasks::value(shared, serialization = "skip")]
#[allow(clippy::large_enum_variant)] // This is a turbo-tasks value
pub enum FinalCssResult {
    Ok {
        output_code: String,

        source_maps: SourceMaps<StructuredSourceMap>,
    },
    Unparsable,
    NotFound,
}

#[turbo_tasks::function]
pub async fn process_css_with_placeholder(
    parse_result: ResolvedVc<ParseCssResult>,
    environment: Option<ResolvedVc<Environment>>,
    feature_flags: LightningCssFeatureFlags,
) -> Result<Vc<CssWithPlaceholderResult>> {
    let result = parse_result.await?;

    match &*result {
        ParseCssResult::Ok {
            stylesheet,
            references,
            url_references,
            code,
            ..
        } => {
            let code = code.await?;
            let code = match &*code {
                FileContent::Content(v) => v.content().to_str()?,
                _ => bail!("this case should be filtered out while parsing"),
            };

            // We use NoMinify because this is not a final css. We need to replace url references,
            // and we do final codegen with proper minification.
            let (result, _) = stylesheet_to_css(
                stylesheet,
                &code,
                false,
                SourceMapGenerationOptions::NONE,
                false,
                None,
                environment,
                feature_flags,
            )
            .await?;

            let exports = result.exports.map(|exports| {
                let mut exports = exports.into_iter().collect::<FxIndexMap<_, _>>();

                exports.sort_keys();

                exports
            });

            Ok(CssWithPlaceholderResult::Ok {
                parse_result,
                exports,
                references: *references,
                url_references: *url_references,
                placeholders: FxHashMap::default(),
            }
            .cell())
        }
        ParseCssResult::Unparsable => Ok(CssWithPlaceholderResult::Unparsable.cell()),
        ParseCssResult::NotFound => Ok(CssWithPlaceholderResult::NotFound.cell()),
    }
}

#[turbo_tasks::function]
pub async fn finalize_css(
    result: Vc<CssWithPlaceholderResult>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    minify: bool,
    origin_source_map: Vc<FileContent>,
    source_map_generation_options: SourceMapGenerationOptions,
    environment: Option<ResolvedVc<Environment>>,
    feature_flags: LightningCssFeatureFlags,
) -> Result<Vc<FinalCssResult>> {
    let result = result.await?;
    match &*result {
        CssWithPlaceholderResult::Ok {
            parse_result,
            url_references,
            ..
        } => {
            let (mut stylesheet, code) = match &*parse_result.await? {
                ParseCssResult::Ok {
                    stylesheet,
                    options,
                    code,
                    ..
                } => (stylesheet_into_static(stylesheet, options.clone()), *code),
                ParseCssResult::Unparsable => return Ok(FinalCssResult::Unparsable.cell()),
                ParseCssResult::NotFound => return Ok(FinalCssResult::NotFound.cell()),
            };

            let url_references = *url_references;

            // Resolving a reference needs the content of the referenced asset to compute its hashed
            // path. Do that concurrently, as getting the content can be slow, e.g. when it needs to
            // be downloaded.
            let url_map: FxHashMap<RcStr, RcStr> = url_references
                .await?
                .iter()
                .map(async |(src, reference)| {
                    let resolved = resolve_url_reference(**reference, chunking_context).await?;
                    Ok(resolved.as_ref().map(|url| (src.clone(), url.clone())))
                })
                .try_flat_join()
                .await?
                .into_iter()
                .collect();

            replace_url_references(&mut stylesheet, &url_map);

            let code = code.await?;
            let code = match &*code {
                FileContent::Content(v) => v.content().to_str()?,
                _ => bail!("this case should be filtered out while parsing"),
            };

            let origin_source_map = if let Some(rope) = origin_source_map.await?.as_content() {
                Some(parcel_sourcemap::SourceMap::from_json(
                    "",
                    &rope.content().to_str()?,
                )?)
            } else {
                None
            };

            let (result, source_maps) = stylesheet_to_css(
                &stylesheet,
                &code,
                minify,
                source_map_generation_options,
                true,
                origin_source_map,
                environment,
                feature_flags,
            )
            .await?;

            Ok(FinalCssResult::Ok {
                output_code: result.code,
                source_maps,
            }
            .cell())
        }
        CssWithPlaceholderResult::Unparsable => Ok(FinalCssResult::Unparsable.cell()),
        CssWithPlaceholderResult::NotFound => Ok(FinalCssResult::NotFound.cell()),
    }
}

#[turbo_tasks::value_trait]
pub trait ParseCss {
    #[turbo_tasks::function]
    async fn parse_css(self: Vc<Self>) -> Result<Vc<ParseCssResult>>;
}

#[turbo_tasks::value_trait]
pub trait ProcessCss: ParseCss {
    #[turbo_tasks::function]
    async fn get_css_with_placeholder(self: Vc<Self>) -> Result<Vc<CssWithPlaceholderResult>>;

    #[turbo_tasks::function]
    async fn finalize_css(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        minify: bool,
    ) -> Result<Vc<FinalCssResult>>;
}

#[turbo_tasks::function]
pub async fn parse_css(
    source: ResolvedVc<Box<dyn Source>>,
    origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    import_context: Option<ResolvedVc<ImportContext>>,
    ty: CssModuleType,
    environment: Option<ResolvedVc<Environment>>,
    feature_flags: LightningCssFeatureFlags,
    module_css_debuggable_idents: bool,
) -> Result<Vc<ParseCssResult>> {
    let span = tracing::info_span!(
        "parse css",
        name = display(source.ident().to_string().await?)
    );
    async move {
        let content = source.content();
        let ident_str = &*source.ident().to_string().await?;
        Ok(match &*content.await? {
            AssetContent::Redirect(..) => ParseCssResult::Unparsable.cell(),
            AssetContent::File(_) | AssetContent::Composed(_) => {
                let file_content = content.file_content().to_resolved().await?;
                match &*file_content.await? {
                    FileContent::NotFound => ParseCssResult::NotFound.cell(),
                    FileContent::Content(file) => match file.content().to_str() {
                        Err(_err) => ParseCssResult::Unparsable.cell(),
                        Ok(string) => {
                            process_content(
                                file_content,
                                string.into_owned(),
                                ident_str,
                                source,
                                origin,
                                import_context,
                                ty,
                                environment,
                                feature_flags,
                                module_css_debuggable_idents,
                            )
                            .await?
                        }
                    },
                }
            }
        })
    }
    .instrument(span)
    .await
}

/// Strips a leading UTF-8 byte-order mark, if present.
fn strip_bom(code: &str) -> &str {
    code.strip_prefix('\u{feff}').unwrap_or(code)
}

/// Builds the [`SourcePos`] for a lightningcss error/warning location.
///
/// Lightning CSS counts columns from the start of the string it's given.
/// Since we hand it a BOM-stripped copy, its column numbers on line 0 are one
/// character behind the same position in the original (un-stripped) source
/// that code frames are rendered from. Add that character back when the
/// original code had a BOM and the location is on its first line.
fn source_pos_for_loc(loc: &lightningcss::error::ErrorLocation, code_had_bom: bool) -> SourcePos {
    SourcePos {
        line: loc.line,
        // lightningcss::ErrorLocation is 1-based for column only
        column: if code_had_bom && loc.line == 0 {
            loc.column
        } else {
            loc.column - 1
        },
    }
}

/// Parse a CSS stylesheet and run CSS module validation.
///
/// Does not handle parser warnings — the caller is responsible for configuring
/// the `warnings` field in `config` and processing collected warnings.
fn parse_css_stylesheet<'a>(
    code: &'a str,
    config: ParserOptions<'a>,
    ty: CssModuleType,
    source: ResolvedVc<Box<dyn Source>>,
) -> Result<StyleSheet<'a>, lightningcss::error::Error<lightningcss::error::ParserError<'a>>> {
    // Lightning CSS tokenizes a leading byte-order mark as content instead of
    // skipping it, which misaligns the parser and rejects the first token.
    let code = strip_bom(code);
    let mut ss = StyleSheet::parse(code, config)?;

    if matches!(ty, CssModuleType::Module) {
        let mut validator = CssValidator { errors: Vec::new() };
        ss.visit(&mut validator).unwrap();

        for err in validator.errors {
            err.report(source);
        }
    }

    Ok(ss)
}

async fn process_content(
    content_vc: ResolvedVc<FileContent>,
    code: String,
    filename: &str,
    source: ResolvedVc<Box<dyn Source>>,
    origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    import_context: Option<ResolvedVc<ImportContext>>,
    ty: CssModuleType,
    environment: Option<ResolvedVc<Environment>>,
    feature_flags: LightningCssFeatureFlags,
    module_css_debuggable_idents: bool,
) -> Result<Vc<ParseCssResult>> {
    #[allow(clippy::needless_lifetimes)]
    fn without_warnings<'i>(config: ParserOptions<'i>) -> ParserOptions<'static> {
        ParserOptions {
            filename: config.filename,
            css_modules: config.css_modules,
            source_index: config.source_index,
            error_recovery: config.error_recovery,
            warnings: None,
            flags: config.flags,
        }
    }

    let code_had_bom = code.starts_with('\u{feff}');

    // `@custom-media` is draft syntax and behind a parser flag.
    //
    // See: https://lightningcss.dev/transpilation.html#custom-media-queries
    let mut flags = ParserFlags::empty();
    let include_features = Features::from_bits_truncate(feature_flags.include)
        & !Features::from_bits_truncate(feature_flags.exclude);
    flags.set(
        ParserFlags::CUSTOM_MEDIA,
        include_features.contains(Features::CustomMediaQueries),
    );

    let config = ParserOptions {
        flags,
        css_modules: match ty {
            CssModuleType::Module => Some(lightningcss::css_modules::Config {
                pattern: Pattern {
                    segments: if module_css_debuggable_idents {
                        smallvec![
                            Segment::Name,
                            Segment::Literal(Cow::Borrowed("__")),
                            Segment::Hash,
                            Segment::Literal(Cow::Borrowed("__")),
                            Segment::Local,
                        ]
                    } else {
                        smallvec![
                            Segment::Hash,
                            Segment::Literal(Cow::Borrowed("_")),
                            Segment::Local,
                        ]
                    },
                },
                dashed_idents: false,
                grid: false,
                container: false,
                ..Default::default()
            }),

            _ => None,
        },
        filename: filename.to_string(),
        error_recovery: true,
        ..Default::default()
    };

    let stylesheet = {
        let warnings: Arc<RwLock<_>> = Default::default();

        match parse_css_stylesheet(
            &code,
            ParserOptions {
                warnings: Some(warnings.clone()),
                ..config.clone()
            },
            ty,
            source,
        ) {
            Ok(mut ss) => {
                for err in warnings.read().unwrap().iter() {
                    // Unsupported pseudo-classes/elements are common in real-world CSS
                    // (vendor prefixes, custom frameworks) and do not prevent the
                    // stylesheet from being used — treat them as recoverable warnings.
                    // All other previously-ignored parser warnings are also surfaced.
                    let severity = match err.kind {
                        lightningcss::error::ParserError::SelectorError(
                            lightningcss::error::SelectorError::UnsupportedPseudoClass(_)
                            | lightningcss::error::SelectorError::UnsupportedPseudoElement(_),
                        ) => IssueSeverity::Warning,

                        lightningcss::error::ParserError::UnexpectedToken(_)
                        | lightningcss::error::ParserError::UnexpectedImportRule
                        | lightningcss::error::ParserError::SelectorError(..)
                        | lightningcss::error::ParserError::EndOfInput => IssueSeverity::Error,

                        _ => IssueSeverity::Warning,
                    };

                    let issue_source = match &err.loc {
                        Some(loc) => IssueSource::from_single_line_col(
                            source,
                            source_pos_for_loc(loc, code_had_bom),
                        ),
                        None => IssueSource::from_source_only(source),
                    };

                    ParsingIssue {
                        severity,
                        msg: err.kind.to_string().into(),
                        stage: IssueStage::Parse,
                        source: issue_source,
                    }
                    .resolved_cell()
                    .emit();
                }

                let targets = *get_lightningcss_browser_targets(
                    environment.as_deref().copied(),
                    true,
                    feature_flags,
                )
                .await?;

                // minify() is actually transform, and it performs operations like CSS modules
                // handling.
                //
                // See: https://github.com/parcel-bundler/lightningcss/issues/935#issuecomment-2739325537
                if let Err(e) = ss.minify(MinifyOptions {
                    targets,
                    ..Default::default()
                }) {
                    let issue_source = match &e.loc {
                        Some(loc) => IssueSource::from_single_line_col(
                            source,
                            source_pos_for_loc(loc, code_had_bom),
                        ),
                        None => IssueSource::from_source_only(source),
                    };
                    ParsingIssue {
                        severity: IssueSeverity::Error,
                        msg: e.kind.to_string().into(),
                        stage: IssueStage::Transform,
                        source: issue_source,
                    }
                    .resolved_cell()
                    .emit();
                    // Re-parse to get a fresh stylesheet since minify may
                    // have partially modified the original.
                    match parse_css_stylesheet(
                        &code,
                        ParserOptions {
                            warnings: None,
                            ..config.clone()
                        },
                        ty,
                        source,
                    ) {
                        Ok(fresh) => {
                            stylesheet_into_static(&fresh, without_warnings(config.clone()))
                        }
                        Err(_) => return Ok(ParseCssResult::Unparsable.cell()),
                    }
                } else {
                    stylesheet_into_static(&ss, without_warnings(config.clone()))
                }
            }
            Err(e) => {
                let issue_source = match &e.loc {
                    Some(loc) => IssueSource::from_single_line_col(
                        source,
                        source_pos_for_loc(loc, code_had_bom),
                    ),
                    None => IssueSource::from_source_only(source),
                };
                ParsingIssue {
                    severity: IssueSeverity::Error,
                    msg: e.kind.to_string().into(),
                    stage: IssueStage::Parse,
                    source: issue_source,
                }
                .resolved_cell()
                .emit();
                return Ok(ParseCssResult::Unparsable.cell());
            }
        }
    };

    let config = without_warnings(config);
    let mut stylesheet = stylesheet_into_static(&stylesheet, config.clone());

    let (references, url_references) =
        analyze_references(&mut stylesheet, source, origin, import_context).await?;

    Ok(ParseCssResult::Ok {
        code: content_vc,
        stylesheet,
        references: ResolvedVc::cell(references),
        url_references: ResolvedVc::cell(url_references),
        options: config,
    }
    .cell())
}

/// Visitor that lints wrong css module usage.
///
/// ```css
/// button {
/// }
/// ```
///
/// is wrong for a css module because it doesn't have a class name.
struct CssValidator {
    errors: Vec<CssError>,
}

#[derive(Debug, PartialEq, Eq)]
enum CssError {
    CssSelectorInModuleNotPure { selector: String },
}

impl CssError {
    fn report(self, source: ResolvedVc<Box<dyn Source>>) {
        match self {
            CssError::CssSelectorInModuleNotPure { selector } => {
                ParsingIssue {
                    severity: IssueSeverity::Error,
                    msg: format!(
                        "Selector \"{selector}\" is not pure. Pure selectors must contain at \
                         least one local class or id."
                    )
                    .into(),
                    stage: IssueStage::Transform,
                    // TODO: This should include the location of the selector in the file.
                    source: IssueSource::from_source_only(source),
                }
                .resolved_cell()
                .emit();
            }
        }
    }
}

/// We only visit top-level selectors.
impl lightningcss::visitor::Visitor<'_> for CssValidator {
    type Error = ();

    fn visit_types(&self) -> lightningcss::visitor::VisitTypes {
        visit_types!(SELECTORS)
    }

    fn visit_selector(
        &mut self,
        selector: &mut lightningcss::selector::Selector<'_>,
    ) -> Result<(), Self::Error> {
        fn is_selector_problematic(sel: &lightningcss::selector::Selector) -> bool {
            sel.iter_raw_parse_order_from(0).all(is_problematic)
        }

        fn is_problematic(c: &lightningcss::selector::Component) -> bool {
            match c {
                parcel_selectors::parser::Component::ID(..)
                | parcel_selectors::parser::Component::Class(..) => false,

                parcel_selectors::parser::Component::Combinator(..)
                | parcel_selectors::parser::Component::AttributeOther(..)
                | parcel_selectors::parser::Component::AttributeInNoNamespaceExists { .. }
                | parcel_selectors::parser::Component::AttributeInNoNamespace { .. }
                | parcel_selectors::parser::Component::ExplicitUniversalType
                | parcel_selectors::parser::Component::Negation(..) => true,

                parcel_selectors::parser::Component::Where(sel) => {
                    sel.iter().all(is_selector_problematic)
                }

                parcel_selectors::parser::Component::LocalName(local) => {
                    // Allow html and body. They are not pure selectors but are allowed.
                    !matches!(&*local.name.0, "html" | "body")
                }
                _ => false,
            }
        }

        if is_selector_problematic(selector) {
            let selector_string = selector
                .to_css_string(PrinterOptions {
                    minify: false,
                    ..Default::default()
                })
                .expect("selector.to_css_string should not fail");
            self.errors.push(CssError::CssSelectorInModuleNotPure {
                selector: selector_string,
            });
        }

        Ok(())
    }
}

fn generate_css_source_map(
    source_map: &parcel_sourcemap::SourceMap,
) -> Result<StructuredSourceMap> {
    let mut builder = SourceMapBuilder::new(None);

    for src in source_map.get_sources() {
        let source = if src.starts_with(&*SOURCE_URL_PROTOCOL) {
            src.clone()
        } else {
            format!("{SOURCE_URL_PROTOCOL}///{src}")
        };
        builder.add_source(source.into());
    }

    for (idx, content) in source_map.get_sources_content().iter().enumerate() {
        builder.set_source_contents(idx as _, Some(content.clone().into()));
    }

    for m in source_map.get_mappings() {
        builder.add_raw(
            m.generated_line,
            m.generated_column,
            m.original.map(|v| v.original_line).unwrap_or_default(),
            m.original.map(|v| v.original_column).unwrap_or_default(),
            m.original.map(|v| v.source).or(Some(0)),
            None,
            false,
        );
    }

    let mut map = builder.into_sourcemap();
    add_default_ignore_list(&mut map);
    StructuredSourceMap::from_swc_map(map)
}

#[turbo_tasks::value]
struct ParsingIssue {
    severity: IssueSeverity,
    msg: RcStr,
    stage: IssueStage,
    source: IssueSource,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for ParsingIssue {
    fn severity(&self) -> IssueSeverity {
        self.severity
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        self.source.file_path().await
    }

    fn stage(&self) -> IssueStage {
        self.stage.clone()
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(match self.stage {
            IssueStage::Parse => rcstr!("Parsing CSS source code failed"),
            IssueStage::Transform => rcstr!("Transforming CSS failed"),
            _ => rcstr!("CSS processing failed"),
        }))
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(self.msg.clone())))
    }

    async fn additional_sources(&self) -> Result<Vec<AdditionalIssueSource>> {
        if let Some(additional) = self.source.to_generated_code_source().await? {
            return Ok(vec![additional]);
        }
        Ok(vec![])
    }
}

#[cfg(test)]
mod tests {
    use lightningcss::{
        css_modules::Pattern,
        stylesheet::{ParserOptions, StyleSheet},
        visitor::Visit,
    };

    use super::{
        CssError, CssValidator, browsers_from_browserslist, parse_browserslist_version,
        source_pos_for_loc, strip_bom,
    };

    fn lint_lightningcss(code: &str) -> Vec<CssError> {
        let mut ss = StyleSheet::parse(
            code,
            ParserOptions {
                css_modules: Some(lightningcss::css_modules::Config {
                    pattern: Pattern::default(),
                    dashed_idents: false,
                    grid: false,
                    container: false,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();

        let mut validator = CssValidator { errors: Vec::new() };
        ss.visit(&mut validator).unwrap();

        validator.errors
    }

    #[track_caller]
    fn assert_lint_success(code: &str) {
        assert_eq!(lint_lightningcss(code), vec![], "lightningcss: {code}");
    }

    #[track_caller]
    fn assert_lint_failure(code: &str) {
        assert_ne!(lint_lightningcss(code), vec![], "lightningcss: {code}");
    }

    // Lightning CSS currently triggers a Miri Stacked Borrows violation in its string parser.
    #[cfg(not(miri))]
    #[test]
    fn css_module_pure_lint() {
        assert_lint_success(
            "html {
                --foo: 1;
            }",
        );

        assert_lint_success(
            "#id {
                color: red;
            }",
        );

        assert_lint_success(
            ".class {
                color: red;
            }",
        );

        assert_lint_success(
            "html.class {
                color: red;
            }",
        );

        assert_lint_success(
            ".class > * {
                color: red;
            }",
        );

        assert_lint_success(
            ".class * {
                color: red;
            }",
        );

        assert_lint_success(
            ":where(.main > *) {
                color: red;
            }",
        );

        assert_lint_success(
            ":where(.main > *, .root > *) {
                color: red;
            }",
        );
        assert_lint_success(
            ".style {
                background-image: var(--foo);
            }",
        );

        assert_lint_failure(
            "div {
                color: red;
            }",
        );

        assert_lint_failure(
            "div > span {
                color: red;
            }",
        );

        assert_lint_failure(
            "div span {
                color: red;
            }",
        );

        assert_lint_failure(
            "div[data-foo] {
                color: red;
            }",
        );

        assert_lint_failure(
            "div[data-foo=\"bar\"] {
                color: red;
            }",
        );

        assert_lint_failure(
            "div[data-foo=\"bar\"] span {
                color: red;
            }",
        );

        assert_lint_failure(
            "* {
                --foo: 1;
            }",
        );

        assert_lint_failure(
            "[data-foo] {
                --foo: 1;
            }",
        );

        assert_lint_failure(
            ":not(.class) {
                --foo: 1;
            }",
        );

        assert_lint_failure(
            ":not(div) {
                --foo: 1;
            }",
        );

        assert_lint_failure(
            ":where(div > *) {
                color: red;
            }",
        );

        assert_lint_failure(
            ":where(div) {
                color: red;
            }",
        );
    }

    // Lightning CSS currently triggers a Miri Stacked Borrows violation in its string parser.
    #[cfg(not(miri))]
    #[test]
    fn strip_bom_lets_lightningcss_parse() {
        let with_bom = "\u{feff}@layer a {}";

        assert!(StyleSheet::parse(with_bom, ParserOptions::default()).is_err());
        assert!(StyleSheet::parse(strip_bom(with_bom), ParserOptions::default()).is_ok());
        assert_eq!(strip_bom("@layer a {}"), "@layer a {}");
    }

    #[test]
    fn source_pos_for_loc_corrects_line_one_column_for_bom_files() {
        // Column reported against the BOM-stripped copy we hand to lightningcss.
        let loc = lightningcss::error::ErrorLocation {
            filename: String::new(),
            line: 0,
            column: 12,
        };

        // No BOM: the existing 1-based-to-0-based conversion is unaffected.
        assert_eq!(source_pos_for_loc(&loc, false).column, 11);

        // With a BOM: add the stripped character back so the position still
        // lines up with the original (un-stripped) source that code frames
        // are read from.
        assert_eq!(source_pos_for_loc(&loc, true).column, 12);

        // Only line 0 (the file's first line) is affected — the BOM never
        // contains a newline, so later lines are already aligned.
        let later_line = lightningcss::error::ErrorLocation {
            filename: String::new(),
            line: 1,
            column: 12,
        };
        assert_eq!(
            source_pos_for_loc(&later_line, true).column,
            source_pos_for_loc(&later_line, false).column,
        );
    }

    #[test]
    fn browsers_from_browserslist_maps_versions_ranges_and_aliases() {
        assert_eq!(
            parse_browserslist_version("15.2-15.3"),
            Some((15 << 16) | (2 << 8))
        );
        assert_eq!(
            parse_browserslist_version("120.1.3"),
            Some((120 << 16) | (1 << 8) | 3)
        );
        assert_eq!(parse_browserslist_version("TP"), None);

        // Empty query produces None (same as LightningCSS's Browsers::from_browserslist).
        assert_eq!(browsers_from_browserslist("").unwrap(), None);

        // Selects minimum version across matching entries and ignores unknown versions.
        let targets =
            browsers_from_browserslist("chrome 110, chrome 120, safari 15.2, chrome 999999")
                .unwrap()
                .expect("expected resolved browsers");
        assert_eq!(targets.chrome, Some(110 << 16));
        assert_eq!(targets.safari, Some((15 << 16) | (2 << 8)));
        assert_eq!(targets.firefox, None);

        // Mobile browser aliases map onto their corresponding LightningCSS fields.
        let mobile = browsers_from_browserslist("last 1 and_chr version, last 1 and_ff version")
            .unwrap()
            .expect("expected resolved mobile browsers");
        assert!(mobile.chrome.is_some());
        assert!(mobile.firefox.is_some());
        assert_eq!(mobile.safari, None);
    }
}
