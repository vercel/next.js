use std::borrow::Cow;

use anyhow::{Result, bail};
use async_trait::async_trait;
use bincode::{Decode, Encode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use swc_core::{
    atoms::Atom,
    common::{DUMMY_SP, GLOBALS, Span, Spanned, source_map::SmallPos},
    ecma::{
        ast::{
            ClassExpr, Decl, ExportSpecifier, Expr, ExprStmt, FnExpr, Lit, ModuleDecl,
            ModuleExportName, ModuleItem, ObjectPatProp, Pat, Program, Stmt, Str, TsAsExpr,
            TsConstAssertion, TsSatisfiesExpr, TsTypeAssertion,
        },
        utils::IsDirective,
    },
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{JoinIterExt, NonLocalValue, ResolvedVc, ValueDefault, Vc, util::WrapFuture};
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    file_source::FileSource,
    ident::AssetIdent,
    issue::{Issue, IssueExt, IssueSeverity, IssueSource, IssueStage, StyledString},
    source::Source,
};
use turbopack_ecmascript::{
    EcmascriptInputTransforms, EcmascriptModuleAssetType,
    analyzer::{
        Bump, ConstantNumber, ConstantValue, JsValue, ObjectPart, ThreadLocal, graph::EvalContext,
    },
    parse::{ParseResult, parse},
};

use crate::{
    app_structure::AppPageLoaderTree,
    next_config::RouteHas,
    next_manifests::ProxyMatcher,
    util::{MiddlewareMatcherKind, NextRuntime},
};

#[derive(
    Default, PartialEq, Eq, Clone, Copy, Debug, Deserialize, NonLocalValue, Encode, Decode,
)]
#[serde(rename_all = "kebab-case")]
pub enum NextSegmentDynamic {
    #[default]
    Auto,
    ForceDynamic,
    Error,
    ForceStatic,
}

#[derive(
    Default, PartialEq, Eq, Clone, Copy, Debug, Deserialize, NonLocalValue, Encode, Decode,
)]
#[serde(rename_all = "kebab-case")]
pub enum NextSegmentFetchCache {
    #[default]
    Auto,
    DefaultCache,
    OnlyCache,
    ForceCache,
    DefaultNoStore,
    OnlyNoStore,
    ForceNoStore,
}

#[derive(Default, PartialEq, Eq, Clone, Copy, Debug, NonLocalValue, Encode, Decode)]
pub enum NextRevalidate {
    #[default]
    Never,
    ForceCache,
    Frequency {
        seconds: u32,
    },
}

#[derive(PartialEq, Eq, Clone, Debug, NonLocalValue, Encode, Decode)]
pub enum NextSegmentRegion {
    Single(RcStr),
    Multiple(Vec<RcStr>),
}

#[derive(PartialEq, Eq, Clone, Copy, Debug, NonLocalValue, Encode, Decode, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NextSegmentRsc {
    Server,
    Client,
}

impl NextSegmentRegion {
    pub fn to_vec(&self) -> Vec<RcStr> {
        match self {
            Self::Single(region) => vec![region.clone()],
            Self::Multiple(regions) => regions.clone(),
        }
    }
}

#[turbo_tasks::value(shared)]
#[derive(Debug, Default, Clone)]
pub struct NextSegmentConfig {
    pub rsc: Option<NextSegmentRsc>,
    pub dynamic: Option<NextSegmentDynamic>,
    pub dynamic_params: Option<bool>,
    pub revalidate: Option<NextRevalidate>,
    pub max_duration: Option<u64>,
    pub fetch_cache: Option<NextSegmentFetchCache>,
    pub runtime: Option<NextRuntime>,
    pub preferred_region: Option<NextSegmentRegion>,
    pub middleware_matcher: Option<Vec<MiddlewareMatcherKind>>,
    pub unstable_allow_dynamic: Option<Vec<RcStr>>,

    /// Whether these exports are defined in the source file.
    pub generate_image_metadata: bool,
    pub generate_sitemaps: bool,
    #[turbo_tasks(unsafe_ignore)]
    #[bincode(with_serde)]
    pub generate_static_params: Option<Span>,
    #[turbo_tasks(unsafe_ignore)]
    #[bincode(with_serde)]
    pub instant: Option<Span>,
    #[turbo_tasks(unsafe_ignore)]
    #[bincode(with_serde)]
    pub prefetch: Option<Span>,
    #[turbo_tasks(unsafe_ignore)]
    #[bincode(with_serde)]
    pub ensure_static: Option<Span>,
}

/// Legacy config fields that are fallbacks for individual exports outside the App Router.
#[derive(Default)]
struct LegacySegmentConfig {
    runtime: Option<NextRuntime>,
    max_duration: Option<u64>,
}

#[turbo_tasks::value_impl]
impl ValueDefault for NextSegmentConfig {
    #[turbo_tasks::function]
    pub fn value_default() -> Vc<Self> {
        NextSegmentConfig::default().cell()
    }
}

impl NextSegmentConfig {
    /// Applies the parent config to this config, setting any unset values to
    /// the parent's values.
    pub fn apply_parent_config(&mut self, parent: &Self) {
        let NextSegmentConfig {
            // A layout's RSC classification does not apply to its child page.
            rsc: _,
            dynamic,
            dynamic_params,
            revalidate,
            max_duration,
            fetch_cache,
            runtime,
            preferred_region,
            // TODO what about these?
            instant: _,
            prefetch: _,
            ensure_static: _,
            // Don't need merging
            middleware_matcher: _,
            unstable_allow_dynamic: _,
            generate_image_metadata: _,
            generate_sitemaps: _,
            generate_static_params: _,
        } = self;
        *dynamic = dynamic.or(parent.dynamic);
        *dynamic_params = dynamic_params.or(parent.dynamic_params);
        *revalidate = revalidate.or(parent.revalidate);
        *max_duration = max_duration.or(parent.max_duration);
        *fetch_cache = fetch_cache.or(parent.fetch_cache);
        *runtime = runtime.or(parent.runtime);
        *preferred_region = preferred_region.take().or(parent.preferred_region.clone());
    }

    /// Applies a config from a parallel route to this config, returning an
    /// error if there are conflicting values.
    pub fn apply_parallel_config(&mut self, parallel_config: &Self) -> Result<()> {
        fn merge_parallel<T: PartialEq + Clone>(
            a: &mut Option<T>,
            b: &Option<T>,
            name: &str,
        ) -> Result<()> {
            match (a.as_ref(), b) {
                (Some(a), Some(b)) if *a != *b => {
                    bail!(
                        "Sibling segment configs have conflicting values for {}",
                        name
                    )
                }
                (None, Some(b)) => {
                    *a = Some(b.clone());
                }
                _ => {}
            }
            Ok(())
        }
        let Self {
            rsc,
            dynamic,
            dynamic_params,
            revalidate,
            max_duration,
            fetch_cache,
            runtime,
            preferred_region,
            // TODO what about these?
            instant: _,
            prefetch: _,
            ensure_static: _,
            // Don't need merging
            middleware_matcher: _,
            unstable_allow_dynamic: _,
            generate_image_metadata: _,
            generate_sitemaps: _,
            generate_static_params: _,
        } = self;
        // Carry the leaf page's RSC classification up through its loader-tree branch. Unlike route
        // segment config, classifications in different parallel branches are not conflicts.
        *rsc = (*rsc).or(parallel_config.rsc);
        merge_parallel(dynamic, &parallel_config.dynamic, "dynamic")?;
        merge_parallel(
            dynamic_params,
            &parallel_config.dynamic_params,
            "dynamicParams",
        )?;
        merge_parallel(revalidate, &parallel_config.revalidate, "revalidate")?;
        merge_parallel(max_duration, &parallel_config.max_duration, "maxDuration")?;
        merge_parallel(fetch_cache, &parallel_config.fetch_cache, "fetchCache")?;
        merge_parallel(runtime, &parallel_config.runtime, "runtime")?;
        match (preferred_region.as_ref(), &parallel_config.preferred_region) {
            (Some(a), Some(b)) if a.to_vec() != b.to_vec() => {
                bail!("Sibling segment configs have conflicting values for preferredRegion")
            }
            (None, Some(b)) => {
                *preferred_region = Some(b.clone());
            }
            _ => {}
        }
        Ok(())
    }

    pub fn get_proxy_matchers(
        &self,
        has_i18n: bool,
        has_i18n_locales: bool,
        base_path: Option<&str>,
    ) -> Option<Vec<ProxyMatcher>> {
        self.middleware_matcher.as_ref().map(|matchers| {
            matchers
                .iter()
                .map(|matcher| {
                    let mut matcher = match matcher {
                        MiddlewareMatcherKind::Str(matcher) => ProxyMatcher {
                            original_source: matcher.as_str().into(),
                            ..Default::default()
                        },
                        MiddlewareMatcherKind::Matcher(matcher) => matcher.clone(),
                    };

                    // Mirrors implementation in get-page-static-info.ts getMiddlewareMatchers
                    let mut source = matcher.original_source.to_string();
                    let is_root = source == "/";
                    let has_locale = matcher.locale;

                    if has_i18n_locales && has_locale {
                        if is_root {
                            source.clear();
                        }
                        source.insert_str(0, "/:nextInternalLocale((?!_next/)[^/.]{1,})");
                    }

                    // Match transport-specific route forms that resolve to the
                    // same page:
                    // - Pages Router data routes: /_next/data/<build-id>/...
                    // - App Router transport routes: .rsc, ...segments/...segment.rsc
                    if is_root {
                        source.push('(');
                        if has_i18n {
                            source.push_str("|\\.json|");
                        }
                        source.push_str("/?index|/?index\\.json|");
                        source.push_str("/?index(?:\\.rsc|\\.segments/.+\\.segment\\.rsc)");
                        source.push_str(")?");
                    } else {
                        source.push_str("{(\\.json|\\.rsc|\\.segments/.+\\.segment\\.rsc)}?");
                    };

                    source.insert_str(0, "/:nextData(_next/data/[^/]{1,})?");

                    if let Some(base_path) = base_path.as_ref() {
                        source.insert_str(0, base_path);
                    }

                    // TODO: The implementation of getMiddlewareMatchers outputs a regex here
                    // using path-to-regexp. Currently there is no
                    // equivalent of that so it post-processes
                    // this value to the relevant regex in manifest-loader.ts
                    matcher.regexp = Some(RcStr::from(source));

                    matcher
                })
                .collect()
        })
    }
}

/// An issue that occurred while parsing the app segment config.
#[turbo_tasks::value(shared)]
pub struct NextSegmentConfigParsingIssue {
    ident: ResolvedVc<AssetIdent>,
    key: RcStr,
    error: RcStr,
    detail: Option<ResolvedVc<StyledString>>,
    source: IssueSource,
    severity: IssueSeverity,
}

#[turbo_tasks::value_impl]
impl NextSegmentConfigParsingIssue {
    #[turbo_tasks::function]
    pub fn new(
        ident: ResolvedVc<AssetIdent>,
        key: RcStr,
        error: RcStr,
        detail: Option<ResolvedVc<StyledString>>,
        source: IssueSource,
        severity: IssueSeverity,
    ) -> Vc<Self> {
        Self {
            ident,
            key,
            error,
            detail,
            source,
            severity,
        }
        .cell()
    }
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for NextSegmentConfigParsingIssue {
    fn severity(&self) -> IssueSeverity {
        self.severity
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Line(vec![
            StyledString::Text(
                format!(
                    "Next.js can't recognize the exported `{}` field in route. ",
                    self.key,
                )
                .into(),
            ),
            StyledString::Text(self.error.clone()),
        ]))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Parse
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.ident.await?.path.clone())
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(rcstr!(
            "The exported configuration object in a source file needs to have a very specific \
             format from which some properties can be statically parsed at compiled-time."
        ))))
    }

    async fn detail(&self) -> Result<Option<StyledString>> {
        match self.detail {
            Some(d) => Ok(Some((*d.await?).clone())),
            None => Ok(None),
        }
    }

    fn documentation_link(&self) -> RcStr {
        rcstr!("https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config")
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }
}

#[turbo_tasks::task_input]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Encode, Decode)]
pub enum ParseSegmentMode {
    Base,
    // Disallows "use client + generateStatic" and ignores/warns about `export const config`
    App,
    // Disallows config = { runtime: "edge" }
    Proxy,
}

/// Parse the raw source code of a file to get the segment config local to that file.
///
/// See [the Next.js documentation for Route Segment
/// Configs](https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config).
///
/// Pages router and middleware use this directly. App router uses
/// `parse_segment_config_from_loader_tree` instead, which aggregates configuration information
/// across multiple files.
///
/// ## A Note on Parsing the Raw Source Code
///
/// A better API would use `ModuleAssetContext::process` to convert the `Source` to a `Module`,
/// instead of parsing the raw source code. That would ensure that things like webpack loaders can
/// run before SWC tries to parse the file, e.g. to strip unsupported syntax using Babel. However,
/// because the config includes `runtime`, we can't know which context to use until after parsing
/// the file.
///
/// This could be solved with speculative parsing:
/// 1. Speculatively process files and extract route segment configs using the Node.js
///    `ModuleAssetContext` first. This is the common/happy codepath.
/// 2. If we get a config specifying `runtime = "edge"`, we should use the Edge runtime's
///    `ModuleAssetContext` and re-process the file(s), extracting the segment config again.
/// 3. If we failed to get a configuration (e.g. a parse error), we need speculatively process with
///    the Edge runtime and look for a `runtime = "edge"` configuration key. If that also fails,
///    then we should report any issues/errors from the first attempt using the Node.js context.
///
/// While a speculative parsing algorithm is straightforward, there are a few factors that make it
/// impractical to implement:
///
/// - The app router config is loaded across many different files (page, layout, or route handler,
///   including an arbitrary number of those files in parallel routes), and once we discover that
///   something specified edge runtime, we must restart that entire loop, so try/reparse logic can't
///   be cleanly encapsulated to an operation over a single file.
///
/// - There's a lot of tracking that needs to happen to later suppress `Issue` collectibles on
///   speculatively-executed `OperationVc`s.
///
/// - Most things default to the node.js runtime and can be overridden to edge runtime, but
///   middleware is an exception, so different codepaths have different defaults.
///
/// The `runtime` option is going to be deprecated, and we may eventually remove edge runtime
/// completely (in Next 18?), so it doesn't make sense to spend a ton of time improving logic around
/// that. In the future, doing this the right way with the `ModuleAssetContext` will be easy (there
/// will only be one, no speculative parsing is needed), and I think it's okay to use a hacky
/// solution for a couple years until that day comes.
///
/// ## What does webpack do?
///
/// The logic is in `packages/next/src/build/analysis/get-page-static-info.ts`, but it's very
/// similar to what we do here.
///
/// There are a couple of notable differences:
///
/// - The webpack implementation uses a regexp (`PARSE_PATTERN`) to skip parsing some files, but
///   this regexp is imperfect and may also suppress some lints that we have. The performance
///   benefit is small, so we're not currently doing this (but we could revisit that decision in the
///   future).
///
/// - The `parseModule` helper function swallows errors (!) returning a `null` ast value when
///   parsing fails. This seems bad, as it may lead to silently-ignored segment configs, so we don't
///   want to do this.
#[turbo_tasks::function]
pub async fn parse_segment_config_from_source(
    source: ResolvedVc<Box<dyn Source>>,
    mode: ParseSegmentMode,
) -> Result<Vc<NextSegmentConfig>> {
    let ident = source.ident().await?;
    let path = &ident.path;

    // Don't try parsing if it's not a javascript file, otherwise it will emit an
    // issue causing the build to "fail".
    if path.path.ends_with(".d.ts")
        || !(path.path.ends_with(".js")
            || path.path.ends_with(".jsx")
            || path.path.ends_with(".ts")
            || path.path.ends_with(".tsx"))
    {
        return Ok(Default::default());
    }

    let result = &*parse(
        *source,
        if path.path.ends_with(".ts") {
            EcmascriptModuleAssetType::Typescript {
                tsx: false,
                analyze_types: false,
            }
        } else if path.path.ends_with(".tsx") {
            EcmascriptModuleAssetType::Typescript {
                tsx: true,
                analyze_types: false,
            }
        } else {
            EcmascriptModuleAssetType::Ecmascript
        },
        EcmascriptInputTransforms::empty(),
        // node_env is not used here: EcmascriptInputTransforms::empty() means no
        // transforms are applied, so TransformContext::node_env is never accessed.
        rcstr!("development"),
        false,
        false,
    )
    .await?;

    let ParseResult::Ok {
        program: Program::Module(module_ast),
        eval_context,
        globals,
        ..
    } = result
    else {
        // The `parse` call has already emitted parse issues in case of `ParseResult::Unparsable`
        return Ok(Default::default());
    };

    // Arena for the `JsValue`s produced while evaluating config expressions;
    // freed when this function returns.
    let arena = ThreadLocal::new();
    let mut config = WrapFuture::new(
        async {
            let mut config = NextSegmentConfig::default();
            let mut legacy_config = LegacySegmentConfig::default();

            let mut parse = async |ident, init, span| {
                parse_config_value(
                    source,
                    mode,
                    &mut config,
                    &mut legacy_config,
                    eval_context,
                    &arena,
                    ident,
                    init,
                    span,
                )
                .await
            };

            for item in &module_ast.body {
                match item {
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(decl)) => match &decl.decl {
                        Decl::Class(decl) => {
                            parse(
                                Cow::Borrowed(decl.ident.sym.as_str()),
                                Some(Cow::Owned(Expr::Class(ClassExpr {
                                    ident: None,
                                    class: decl.class.clone(),
                                }))),
                                decl.span(),
                            )
                            .await?
                        }
                        Decl::Fn(decl) => {
                            parse(
                                Cow::Borrowed(decl.ident.sym.as_str()),
                                Some(Cow::Owned(Expr::Fn(FnExpr {
                                    ident: None,
                                    function: decl.function.clone(),
                                }))),
                                decl.span(),
                            )
                            .await?
                        }
                        Decl::Var(decl) => {
                            for decl in &decl.decls {
                                let Some(ident) = decl.name.as_ident() else {
                                    // This reader only sees identifier declarators, so a
                                    // destructuring pattern would hide the config from it
                                    // while the runtime still reads the value.
                                    let mut bound = Vec::new();
                                    collect_pattern_bindings(&decl.name, &mut bound);

                                    for (name, span) in bound {
                                        if is_route_segment_config(mode, name.as_str()) {
                                            report_destructured_route_segment_config(
                                                source,
                                                name.as_str(),
                                                span,
                                            )
                                            .await?;
                                        }
                                    }

                                    continue;
                                };

                                let key = &ident.id.sym;

                                parse(
                                    Cow::Borrowed(key.as_str()),
                                    Some(
                                        decl.init.as_deref().map(Cow::Borrowed).unwrap_or_else(
                                            || Cow::Owned(*Expr::undefined(DUMMY_SP)),
                                        ),
                                    ),
                                    // The config object can span hundreds of lines. Don't
                                    // highlight the whole thing
                                    if key == "config" {
                                        ident.id.span
                                    } else {
                                        decl.span()
                                    },
                                )
                                .await?;
                            }
                        }
                        _ => continue,
                    },
                    ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(named)) => {
                        for specifier in &named.specifiers {
                            if let ExportSpecifier::Named(named) = specifier {
                                parse(
                                    match named.exported.as_ref().unwrap_or(&named.orig) {
                                        ModuleExportName::Ident(ident) => {
                                            Cow::Borrowed(ident.sym.as_str())
                                        }
                                        ModuleExportName::Str(s) => s.value.to_string_lossy(),
                                    },
                                    None,
                                    specifier.span(),
                                )
                                .await?;
                            }
                        }
                    }
                    _ => {
                        continue;
                    }
                }
            }
            // Individual exports take precedence over legacy config fields, regardless of
            // export order. App Router ignores legacy config, so its fallback stays empty.
            config.runtime = config.runtime.or(legacy_config.runtime);
            config.max_duration = config.max_duration.or(legacy_config.max_duration);
            anyhow::Ok(config)
        },
        |f, ctx| GLOBALS.set(globals, || f.poll(ctx)),
    )
    .await?;

    let is_client_entry = module_ast
        .body
        .iter()
        .take_while(|i| match i {
            ModuleItem::Stmt(stmt) => stmt.directive_continue(),
            ModuleItem::ModuleDecl(_) => false,
        })
        .filter_map(|i| i.as_stmt())
        .any(|f| match f {
            Stmt::Expr(ExprStmt { expr, .. }) => match &**expr {
                Expr::Lit(Lit::Str(Str { value, .. })) => value == "use client",
                _ => false,
            },
            _ => false,
        });

    config.rsc = Some(if is_client_entry {
        NextSegmentRsc::Client
    } else {
        NextSegmentRsc::Server
    });

    if mode == ParseSegmentMode::App && is_client_entry {
        if let Some(span) = config.generate_static_params {
            invalid_config(
                source,
                "generateStaticParams",
                span,
                rcstr!(
                    "App pages cannot use both \"use client\" and export function \
                     \"generateStaticParams()\"."
                ),
                None,
                IssueSeverity::Error,
            )
            .await?;
        }

        let server_only_route_configs = [
            ("instant", config.instant),
            ("prefetch", config.prefetch),
            ("ensureStatic", config.ensure_static),
        ];
        for (config_name, usage) in server_only_route_configs {
            if let Some(span) = usage {
                invalid_config(
                    source,
                    config_name,
                    span,
                    format!(
                        "\"{}\" is a route segment config and can only be used when the segment \
                         is a Server Component module. Remove the \"use client\" directive to use \
                         this API.",
                        config_name
                    )
                    .into(),
                    None,
                    IssueSeverity::Error,
                )
                .await?;
            }
        }
    }

    Ok(config.cell())
}

async fn invalid_config(
    source: ResolvedVc<Box<dyn Source>>,
    key: &str,
    span: Span,
    error: RcStr,
    value: Option<&JsValue<'_>>,
    severity: IssueSeverity,
) -> Result<()> {
    let detail = if let Some(value) = value {
        let (explainer, hints) = value.explain(2, 0);
        Some(*StyledString::Text(format!("Got {explainer}.{hints}").into()).resolved_cell())
    } else {
        None
    };

    NextSegmentConfigParsingIssue::new(
        source.ident(),
        key.into(),
        error,
        detail,
        IssueSource::from_swc_offsets(source, span.lo.to_u32(), span.hi.to_u32()),
        severity,
    )
    .to_resolved()
    .await?
    .emit();
    Ok(())
}

/// Route segment config exports read by the pages and proxy readers. Keep this
/// limited to the pages config schema: rejecting an app-only name here would
/// make Turbopack reject a pages file that the webpack reader accepts.
const PAGES_ROUTE_SEGMENT_CONFIG_EXPORTS: &[&str] = &["config", "maxDuration", "runtime"];

/// Route segment config exports read by app entries. Their values are read
/// from the module's exports, so they have to be bound by a single identifier:
/// a destructuring pattern hides the exported name from this reader while the
/// runtime still reads the value, which would leave the config silently in
/// effect and unvalidated. `experimental_ppr` is read by the other bundler's
/// reader, and `unstable_dynamicStaleTime` by the TypeScript schema; both are
/// listed here so the bundlers reject the same app-entry names.
///
/// The entry exports that are only recorded (`generateStaticParams`,
/// `generateSitemaps`, `generateImageMetadata`) are deliberately not listed.
const APP_ROUTE_SEGMENT_CONFIG_EXPORTS: &[&str] = &[
    "config",
    "dynamic",
    "dynamicParams",
    "ensureStatic",
    "experimental_ppr",
    "fetchCache",
    "instant",
    "maxDuration",
    "prefetch",
    "preferredRegion",
    "revalidate",
    "runtime",
    "unstable_dynamicStaleTime",
];

fn is_route_segment_config(mode: ParseSegmentMode, name: &str) -> bool {
    match mode {
        ParseSegmentMode::App => APP_ROUTE_SEGMENT_CONFIG_EXPORTS.contains(&name),
        ParseSegmentMode::Base | ParseSegmentMode::Proxy => {
            PAGES_ROUTE_SEGMENT_CONFIG_EXPORTS.contains(&name)
        }
    }
}

/// Collects the names a destructuring pattern binds, in source order. Property
/// keys are not bindings, so `{ dynamic: local }` contributes `local` while
/// `{ dynamic }` contributes `dynamic`.
fn collect_pattern_bindings(pat: &Pat, found: &mut Vec<(Atom, Span)>) {
    match pat {
        Pat::Ident(ident) => found.push((ident.sym.clone(), ident.span)),
        Pat::Array(array) => {
            for element in array.elems.iter().flatten() {
                collect_pattern_bindings(element, found);
            }
        }
        Pat::Object(object) => {
            for prop in &object.props {
                match prop {
                    ObjectPatProp::KeyValue(key_value) => {
                        collect_pattern_bindings(&key_value.value, found)
                    }
                    ObjectPatProp::Assign(assign) => {
                        found.push((assign.key.sym.clone(), assign.key.span))
                    }
                    ObjectPatProp::Rest(rest) => collect_pattern_bindings(&rest.arg, found),
                }
            }
        }
        Pat::Rest(rest) => collect_pattern_bindings(&rest.arg, found),
        Pat::Assign(assign) => collect_pattern_bindings(&assign.left, found),
        _ => {}
    }
}

/// The pattern is rejected as syntax and the value is never evaluated, so
/// `export const { dynamic } = { dynamic: 'force-dynamic' }` is an error even
/// though the pattern's value is statically known.
async fn report_destructured_route_segment_config(
    source: ResolvedVc<Box<dyn Source>>,
    name: &str,
    span: Span,
) -> Result<()> {
    let replacement = if name == "config" {
        "config = { ... }".to_string()
    } else {
        format!("{name} = ...")
    };

    invalid_config(
        source,
        name,
        span,
        format!(
            "Route segment config \"{name}\" cannot be destructured. Use `export const \
             {replacement}` instead."
        )
        .into(),
        None,
        IssueSeverity::Error,
    )
    .await
}

async fn parse_config_value(
    source: ResolvedVc<Box<dyn Source>>,
    mode: ParseSegmentMode,
    config: &mut NextSegmentConfig,
    legacy_config: &mut LegacySegmentConfig,
    eval_context: &EvalContext,
    arena: &ThreadLocal<Bump>,
    key: Cow<'_, str>,
    init: Option<Cow<'_, Expr>>,
    span: Span,
) -> Result<()> {
    let get_value = || {
        let init = init.as_deref();
        // Unwrap typecasts such as `export const config = { .. } satisfies ProxyConfig`, usually
        // this is already transpiled away, but we are looking at the original source here.
        let init = match init {
            Some(Expr::TsAs(TsAsExpr { expr, .. }))
            | Some(Expr::TsTypeAssertion(TsTypeAssertion { expr, .. }))
            | Some(Expr::TsConstAssertion(TsConstAssertion { expr, .. }))
            | Some(Expr::TsSatisfies(TsSatisfiesExpr { expr, .. })) => Some(&**expr),
            _ => init,
        };
        init.map(|init| eval_context.eval(arena.get_or_default(), init))
            .map(|v| {
                // Special case, as we don't call `link` here: assume that `undefined` is a free
                // variable.
                if let JsValue::FreeVar(name) = &v
                    && name == "undefined"
                {
                    JsValue::Constant(ConstantValue::Undefined)
                } else {
                    v
                }
            })
    };

    match &*key {
        "config" => {
            let Some(value) = get_value() else {
                return invalid_config(
                    source,
                    "config",
                    span,
                    rcstr!("It mustn't be reexported."),
                    None,
                    IssueSeverity::Error,
                )
                .await;
            };

            if mode == ParseSegmentMode::App {
                return invalid_config(
                    source,
                    "config",
                    span,
                    rcstr!(
                        "Page config in `config` is deprecated and ignored, use individual \
                         exports instead."
                    ),
                    Some(&value),
                    IssueSeverity::Warning,
                )
                .await;
            }

            let JsValue::Object { parts, .. } = &value else {
                return invalid_config(
                    source,
                    "config",
                    span,
                    rcstr!("It needs to be a static object."),
                    Some(&value),
                    IssueSeverity::Error,
                )
                .await;
            };

            for part in parts {
                let ObjectPart::KeyValue(key, value) = part else {
                    return invalid_config(
                        source,
                        "config",
                        span,
                        rcstr!("It contains unsupported spread."),
                        Some(&value),
                        IssueSeverity::Error,
                    )
                    .await;
                };

                let Some(key) = key.as_str() else {
                    return invalid_config(
                        source,
                        "config",
                        span,
                        rcstr!("It must only contain string keys."),
                        Some(value),
                        IssueSeverity::Error,
                    )
                    .await;
                };

                if matches!(value, JsValue::Constant(ConstantValue::Undefined)) {
                    continue;
                }
                match key {
                    "runtime" => {
                        let Some(val) = value.as_str() else {
                            return invalid_config(
                                source,
                                "config",
                                span,
                                rcstr!("`runtime` needs to be a static string."),
                                Some(value),
                                IssueSeverity::Error,
                            )
                            .await;
                        };

                        let runtime = match serde_json::from_value(Value::String(val.to_string())) {
                            Ok(runtime) => Some(runtime),
                            Err(err) => {
                                return invalid_config(
                                    source,
                                    "config",
                                    span,
                                    format!("`runtime` has an invalid value: {err}.").into(),
                                    Some(value),
                                    IssueSeverity::Error,
                                )
                                .await;
                            }
                        };

                        if mode == ParseSegmentMode::Proxy && runtime == Some(NextRuntime::Edge) {
                            invalid_config(
                                source,
                                "config",
                                span,
                                rcstr!("Proxy does not support Edge runtime."),
                                Some(value),
                                IssueSeverity::Error,
                            )
                            .await?;
                            continue;
                        }

                        legacy_config.runtime = runtime
                    }
                    "matcher" => {
                        config.middleware_matcher =
                            parse_route_matcher_from_js_value(source, span, value).await?;
                    }
                    "unstable_allowDynamic" => {
                        config.unstable_allow_dynamic = parse_static_string_or_array_from_js_value(
                            source,
                            span,
                            "config",
                            "unstable_allowDynamic",
                            value,
                        )
                        .await?;
                    }
                    "regions" => {
                        config.preferred_region = parse_preferred_region_from_js_value(
                            source, span, "config", "regions", value,
                        )
                        .await?;
                    }
                    "maxDuration" => {
                        legacy_config.max_duration = match parse_max_duration(value) {
                            Ok(duration) => duration,
                            Err(error) => {
                                return invalid_config(
                                    source,
                                    "config",
                                    span,
                                    format!("`maxDuration` {error}").into(),
                                    Some(value),
                                    IssueSeverity::Error,
                                )
                                .await;
                            }
                        };
                    }
                    _ => {
                        // Ignore,
                    }
                }
            }
        }
        "dynamic" => {
            let Some(value) = get_value() else {
                return invalid_config(
                    source,
                    "dynamic",
                    span,
                    rcstr!("It mustn't be reexported."),
                    None,
                    IssueSeverity::Error,
                )
                .await;
            };
            if matches!(value, JsValue::Constant(ConstantValue::Undefined)) {
                return Ok(());
            }
            let Some(val) = value.as_str() else {
                return invalid_config(
                    source,
                    "dynamic",
                    span,
                    rcstr!("It needs to be a static string."),
                    Some(&value),
                    IssueSeverity::Error,
                )
                .await;
            };

            config.dynamic = match serde_json::from_value(Value::String(val.to_string())) {
                Ok(dynamic) => Some(dynamic),
                Err(err) => {
                    return invalid_config(
                        source,
                        "dynamic",
                        span,
                        format!("It has an invalid value: {err}.").into(),
                        Some(&value),
                        IssueSeverity::Error,
                    )
                    .await;
                }
            };
        }
        "dynamicParams" => {
            let Some(value) = get_value() else {
                return invalid_config(
                    source,
                    "dynamicParams",
                    span,
                    rcstr!("It mustn't be reexported."),
                    None,
                    IssueSeverity::Error,
                )
                .await;
            };
            if matches!(value, JsValue::Constant(ConstantValue::Undefined)) {
                return Ok(());
            }
            let Some(val) = value.as_bool() else {
                return invalid_config(
                    source,
                    "dynamicParams",
                    span,
                    rcstr!("It needs to be a static boolean."),
                    Some(&value),
                    IssueSeverity::Error,
                )
                .await;
            };

            config.dynamic_params = Some(val);
        }
        "revalidate" => {
            let Some(value) = get_value() else {
                return invalid_config(
                    source,
                    "revalidate",
                    span,
                    rcstr!("It mustn't be reexported."),
                    None,
                    IssueSeverity::Error,
                )
                .await;
            };

            match value {
                JsValue::Constant(ConstantValue::Num(ConstantNumber(val))) if val >= 0.0 => {
                    config.revalidate = Some(NextRevalidate::Frequency {
                        seconds: val as u32,
                    });
                }
                JsValue::Constant(ConstantValue::False) => {
                    config.revalidate = Some(NextRevalidate::Never);
                }
                JsValue::Constant(ConstantValue::Str(str)) if str.as_str() == "force-cache" => {
                    config.revalidate = Some(NextRevalidate::ForceCache);
                }
                _ => {
                    //noop; revalidate validation occurs in runtime at
                    //https://github.com/vercel/next.js/blob/cd46c221d2b7f796f963d2b81eea1e405023db23/packages/next/src/server/lib/patch-fetch.ts#L20
                }
            }
        }
        "maxDuration" => {
            let Some(value) = get_value() else {
                return invalid_config(
                    source,
                    "maxDuration",
                    span,
                    rcstr!("It mustn't be reexported."),
                    None,
                    IssueSeverity::Error,
                )
                .await;
            };

            config.max_duration = match parse_max_duration(&value) {
                Ok(duration) => duration,
                Err(error) => {
                    return invalid_config(
                        source,
                        "maxDuration",
                        span,
                        format!("It {error}").into(),
                        Some(&value),
                        IssueSeverity::Error,
                    )
                    .await;
                }
            };
        }
        "fetchCache" => {
            let Some(value) = get_value() else {
                return invalid_config(
                    source,
                    "fetchCache",
                    span,
                    rcstr!("It mustn't be reexported."),
                    None,
                    IssueSeverity::Error,
                )
                .await;
            };
            if matches!(value, JsValue::Constant(ConstantValue::Undefined)) {
                return Ok(());
            }
            let Some(val) = value.as_str() else {
                return invalid_config(
                    source,
                    "fetchCache",
                    span,
                    rcstr!("It needs to be a static string."),
                    Some(&value),
                    IssueSeverity::Error,
                )
                .await;
            };

            config.fetch_cache = match serde_json::from_value(Value::String(val.to_string())) {
                Ok(fetch_cache) => Some(fetch_cache),
                Err(err) => {
                    return invalid_config(
                        source,
                        "fetchCache",
                        span,
                        format!("It has an invalid value: {err}.").into(),
                        Some(&value),
                        IssueSeverity::Error,
                    )
                    .await;
                }
            };
        }
        "runtime" => {
            let Some(value) = get_value() else {
                return invalid_config(
                    source,
                    "runtime",
                    span,
                    rcstr!("It mustn't be reexported."),
                    None,
                    IssueSeverity::Error,
                )
                .await;
            };
            if matches!(value, JsValue::Constant(ConstantValue::Undefined)) {
                return Ok(());
            }
            let Some(val) = value.as_str() else {
                return invalid_config(
                    source,
                    "runtime",
                    span,
                    rcstr!("It needs to be a static string."),
                    Some(&value),
                    IssueSeverity::Error,
                )
                .await;
            };

            config.runtime = match serde_json::from_value(Value::String(val.to_string())) {
                Ok(runtime) => Some(runtime),
                Err(err) => {
                    return invalid_config(
                        source,
                        "runtime",
                        span,
                        format!("It has an invalid value: {err}.").into(),
                        Some(&value),
                        IssueSeverity::Error,
                    )
                    .await;
                }
            };
        }
        "preferredRegion" => {
            let Some(value) = get_value() else {
                return invalid_config(
                    source,
                    "preferredRegion",
                    span,
                    rcstr!("It mustn't be reexported."),
                    None,
                    IssueSeverity::Error,
                )
                .await;
            };
            if matches!(value, JsValue::Constant(ConstantValue::Undefined)) {
                return Ok(());
            }

            config.preferred_region = parse_preferred_region_from_js_value(
                source,
                span,
                "preferredRegion",
                "preferredRegion",
                &value,
            )
            .await?;
        }
        "generateImageMetadata" => {
            config.generate_image_metadata = true;
        }
        "generateSitemaps" => {
            config.generate_sitemaps = true;
        }
        "generateStaticParams" => {
            config.generate_static_params = Some(span);
        }
        "instant" => {
            config.instant = Some(span);
        }
        "prefetch" => {
            config.prefetch = Some(span);
        }
        "ensureStatic" => {
            config.ensure_static = Some(span);
        }
        _ => {}
    }

    Ok(())
}

fn parse_max_duration(value: &JsValue<'_>) -> Result<Option<u64>, &'static str> {
    if matches!(value, JsValue::Constant(ConstantValue::Undefined)) {
        return Ok(None);
    }
    let JsValue::Constant(ConstantValue::Num(ConstantNumber(val))) = value else {
        return Err("needs to be a static number.");
    };
    // u64::MAX rounds up to 2^64 as f64, so the upper bound must be exclusive.
    if !val.is_finite() || *val < 0.0 || val.fract() != 0.0 || *val >= u64::MAX as f64 {
        return Err("needs to be a non-negative integer less than 18446744073709551616.");
    }
    Ok(Some(*val as u64))
}

async fn parse_preferred_region_from_js_value(
    source: ResolvedVc<Box<dyn Source>>,
    span: Span,
    key: &str,
    sub_key: &str,
    value: &JsValue<'_>,
) -> Result<Option<NextSegmentRegion>> {
    let is_array = matches!(value, JsValue::Array { .. });
    Ok(
        parse_static_string_or_array_from_js_value(source, span, key, sub_key, value)
            .await?
            .and_then(|regions| {
                if is_array {
                    Some(NextSegmentRegion::Multiple(regions))
                } else {
                    regions.into_iter().next().map(NextSegmentRegion::Single)
                }
            }),
    )
}

async fn parse_static_string_or_array_from_js_value(
    source: ResolvedVc<Box<dyn Source>>,
    span: Span,
    key: &str,
    sub_key: &str,
    value: &JsValue<'_>,
) -> Result<Option<Vec<RcStr>>> {
    Ok(match value {
        // Single value is turned into a single-element Vec.
        JsValue::Constant(ConstantValue::Str(str)) => Some(vec![str.to_string().into()]),
        // Array of strings is turned into a Vec. If one of the values in not a String it
        // will error.
        JsValue::Array { items, .. } => {
            let mut result = Vec::new();
            for (i, item) in items.iter().enumerate() {
                if let Some(str) = item.as_str() {
                    result.push(str.to_string().into());
                } else {
                    invalid_config(
                        source,
                        key,
                        span,
                        format!(
                            "Entry `{sub_key}[{i}]` needs to be a static string or array of \
                             static strings."
                        )
                        .into(),
                        Some(item),
                        IssueSeverity::Error,
                    )
                    .await?;
                }
            }
            Some(result)
        }
        _ => {
            invalid_config(
                source,
                key,
                span,
                if sub_key != key {
                    format!("`{sub_key}` needs to be a static string or array of static strings.")
                        .into()
                } else {
                    rcstr!("It needs to be a static string or array of static strings.")
                },
                Some(value),
                IssueSeverity::Error,
            )
            .await?;
            return Ok(None);
        }
    })
}

async fn parse_route_matcher_from_js_value(
    source: ResolvedVc<Box<dyn Source>>,
    span: Span,
    value: &JsValue<'_>,
) -> Result<Option<Vec<MiddlewareMatcherKind>>> {
    let parse_matcher_kind_matcher =
        async |value: &JsValue<'_>, sub_key: &str, matcher_idx: usize| {
            let mut route_has = vec![];
            if let JsValue::Array { items, .. } = value {
                for (i, item) in items.iter().enumerate() {
                    if let JsValue::Object { parts, .. } = item {
                        let mut route_type = None;
                        let mut route_key = None;
                        let mut route_value = None;

                        for matcher_part in parts {
                            if let ObjectPart::KeyValue(part_key, part_value) = matcher_part {
                                match part_key.as_str() {
                                    Some("type") => {
                                        if let Some(part_value) = part_value.as_str().filter(|v| {
                                            *v == "header"
                                                || *v == "cookie"
                                                || *v == "query"
                                                || *v == "host"
                                        }) {
                                            route_type = Some(part_value);
                                        } else {
                                            invalid_config(
                                                source,
                                                "config",
                                                span,
                                                format!(
                                                    "`matcher[{matcher_idx}].{sub_key}[{i}].type` \
                                                     must be one of the strings: 'header', \
                                                     'cookie', 'query', 'host'"
                                                )
                                                .into(),
                                                Some(part_value),
                                                IssueSeverity::Error,
                                            )
                                            .await?;
                                        }
                                    }
                                    Some("key") => {
                                        if let Some(part_value) = part_value.as_str() {
                                            route_key = Some(part_value);
                                        } else {
                                            invalid_config(
                                                source,
                                                "config",
                                                span,
                                                format!(
                                                    "`matcher[{matcher_idx}].{sub_key}[{i}].key` \
                                                     must be a string"
                                                )
                                                .into(),
                                                Some(part_value),
                                                IssueSeverity::Error,
                                            )
                                            .await?;
                                        }
                                    }
                                    Some("value") => {
                                        if let Some(part_value) = part_value.as_str() {
                                            route_value = Some(part_value);
                                        } else {
                                            invalid_config(
                                                source,
                                                "config",
                                                span,
                                                format!(
                                                    "`matcher[{matcher_idx}].{sub_key}[{i}].\
                                                     value` must be a string"
                                                )
                                                .into(),
                                                Some(part_value),
                                                IssueSeverity::Error,
                                            )
                                            .await?;
                                        }
                                    }
                                    _ => {
                                        invalid_config(
                                            source,
                                            "config",
                                            span,
                                            format!(
                                                "Unexpected property in \
                                                 `matcher[{matcher_idx}].{sub_key}[{i}]` object"
                                            )
                                            .into(),
                                            Some(part_key),
                                            IssueSeverity::Error,
                                        )
                                        .await?;
                                    }
                                }
                            }
                        }
                        let r = match route_type {
                            Some("header") => route_key.map(|route_key| RouteHas::Header {
                                key: route_key.into(),
                                value: route_value.map(From::from),
                            }),
                            Some("cookie") => route_key.map(|route_key| RouteHas::Cookie {
                                key: route_key.into(),
                                value: route_value.map(From::from),
                            }),
                            Some("query") => route_key.map(|route_key| RouteHas::Query {
                                key: route_key.into(),
                                value: route_value.map(From::from),
                            }),
                            Some("host") => route_value.map(|route_value| RouteHas::Host {
                                value: route_value.into(),
                            }),
                            _ => None,
                        };

                        if let Some(r) = r {
                            route_has.push(r);
                        }
                    }
                }
            }

            anyhow::Ok(route_has)
        };

    let mut matchers = vec![];

    match value {
        JsValue::Constant(ConstantValue::Str(matcher)) => {
            matchers.push(MiddlewareMatcherKind::Str(matcher.to_string()));
        }
        JsValue::Array { items, .. } => {
            for (i, item) in items.iter().enumerate() {
                if let Some(matcher) = item.as_str() {
                    matchers.push(MiddlewareMatcherKind::Str(matcher.to_string()));
                } else if let JsValue::Object { parts, .. } = item {
                    let mut matcher = ProxyMatcher::default();
                    let mut had_source = false;
                    for matcher_part in parts {
                        if let ObjectPart::KeyValue(key, value) = matcher_part {
                            match key.as_str() {
                                Some("source") => {
                                    if let Some(value) = value.as_str() {
                                        // TODO the actual validation would be:
                                        // - starts with /
                                        // - at most 4096 chars
                                        // - can be parsed with `path-to-regexp`
                                        had_source = true;
                                        matcher.original_source = value.into();
                                    } else {
                                        invalid_config(
                                            source,
                                            "config",
                                            span,
                                            format!(
                                                "`source` in `matcher[{i}]` object must be a \
                                                 string"
                                            )
                                            .into(),
                                            Some(value),
                                            IssueSeverity::Error,
                                        )
                                        .await?;
                                    }
                                }
                                Some("locale") => {
                                    if let Some(value) = value.as_bool()
                                        && !value
                                    {
                                        matcher.locale = false;
                                    } else if matches!(
                                        value,
                                        JsValue::Constant(ConstantValue::Undefined)
                                    ) {
                                        // ignore
                                    } else {
                                        invalid_config(
                                            source,
                                            "config",
                                            span,
                                            format!(
                                                "`locale` in `matcher[{i}]` object must be false \
                                                 or undefined"
                                            )
                                            .into(),
                                            Some(value),
                                            IssueSeverity::Error,
                                        )
                                        .await?;
                                    }
                                }
                                Some("missing") => {
                                    matcher.missing =
                                        Some(parse_matcher_kind_matcher(value, "missing", i).await?)
                                }
                                Some("has") => {
                                    matcher.has =
                                        Some(parse_matcher_kind_matcher(value, "has", i).await?)
                                }
                                Some("regexp") => {
                                    // ignored for now
                                }
                                _ => {
                                    invalid_config(
                                        source,
                                        "config",
                                        span,
                                        format!("Unexpected property in `matcher[{i}]` object")
                                            .into(),
                                        Some(key),
                                        IssueSeverity::Error,
                                    )
                                    .await?;
                                }
                            }
                        }
                    }
                    if !had_source {
                        invalid_config(
                            source,
                            "config",
                            span,
                            format!("Missing `source` in `matcher[{i}]` object").into(),
                            Some(value),
                            IssueSeverity::Error,
                        )
                        .await?;
                    }

                    matchers.push(MiddlewareMatcherKind::Matcher(matcher));
                } else {
                    invalid_config(
                        source,
                        "config",
                        span,
                        format!(
                            "Entry `matcher[{i}]` need to be static strings or static objects."
                        )
                        .into(),
                        Some(value),
                        IssueSeverity::Error,
                    )
                    .await?;
                }
            }
        }
        _ => {
            invalid_config(
                source,
                "config",
                span,
                rcstr!(
                    "`matcher` needs to be a static string or array of static strings or array of \
                     static objects."
                ),
                Some(value),
                IssueSeverity::Error,
            )
            .await?
        }
    }

    Ok(if matchers.is_empty() {
        None
    } else {
        Some(matchers)
    })
}

/// A wrapper around [`parse_segment_config_from_source`] that merges route segment configuration
/// information from all relevant files (page, layout, parallel routes, etc).
#[turbo_tasks::function]
pub async fn parse_segment_config_from_loader_tree(
    loader_tree: Vc<AppPageLoaderTree>,
) -> Result<Vc<NextSegmentConfig>> {
    let loader_tree = &*loader_tree.await?;

    Ok(parse_segment_config_from_loader_tree_internal(loader_tree)
        .await?
        .cell())
}

async fn parse_segment_config_from_loader_tree_internal(
    loader_tree: &AppPageLoaderTree,
) -> Result<NextSegmentConfig> {
    let mut config = NextSegmentConfig::default();

    let parallel_configs = loader_tree
        .parallel_routes
        .values()
        .map(|loader_tree| Box::pin(parse_segment_config_from_loader_tree_internal(loader_tree)))
        .join()
        .await;

    for tree in parallel_configs {
        config.apply_parallel_config(&tree?)?;
    }

    let modules = &loader_tree.modules;
    for path in [
        modules.page.clone(),
        modules.default.clone(),
        modules.layout.clone(),
    ]
    .into_iter()
    .flatten()
    {
        // The synthetic global 404 uses global-not-found as its layout module, but it is not
        // a route segment layout. Its exports do not select the entry's runtime or deployment
        // configuration; webpack always builds this standalone entry for Node.js.
        if modules.global_not_found.as_ref() == Some(&path) {
            continue;
        }
        let source = Vc::upcast(FileSource::new(path.clone()));
        config.apply_parent_config(
            &*parse_segment_config_from_source(source, ParseSegmentMode::App).await?,
        );
    }

    Ok(config)
}
