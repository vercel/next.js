use std::{path::Path, sync::LazyLock};

use anyhow::{Context, Result, bail};
use futures::FutureExt;
use indoc::formatdoc;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use regex::Regex;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{Completion, ResolvedVc, Vc};
use turbo_tasks_env::{CommandLineProcessEnv, ProcessEnv};
use turbo_tasks_fetch::{FetchClientConfig, HttpResponseBody};
use turbo_tasks_fs::{
    DiskFileSystem, File, FileContent, FileSystem, FileSystemPath,
    json::parse_json_with_source_context,
};
use turbo_tasks_hash::hash_xxh3_hash64;
use turbopack::evaluate_context::node_evaluate_asset_context;
use turbopack_core::{
    asset::{Asset, AssetContent},
    context::AssetContext,
    ident::{AssetIdent, Layer},
    issue::{IssueExt, IssueSeverity},
    module_graph::{ModuleGraph, ModuleGraphOptions, SingleModuleGraph},
    reference_type::{InnerAssets, ReferenceType},
    resolve::{
        ResolveResult,
        options::{ImportMapResult, ImportMappingReplacement, ReplacedImportMapping},
        parse::Request,
        pattern::Pattern,
    },
    source::Source,
    virtual_source::VirtualSource,
};
use turbopack_node::{
    debug::should_debug,
    evaluate::{evaluate, get_evaluate_entries},
    execution_context::ExecutionContext,
};

use crate::{
    embed_js::next_js_file_path,
    mode::NextMode,
    next_font::{
        font_fallback::{FontFallback, FontFallbacks},
        google::{
            font_fallback::get_font_fallback,
            options::{FontDataEntry, FontWeights, NextFontGoogleOptions, options_from_request},
            stylesheet::build_stylesheet,
            util::{get_font_axes, get_stylesheet_url},
        },
        issue::GoogleFontsFetchIssue,
        util::{
            FontCssProperties, FontFamilyType, can_use_next_font, get_request_hash, get_request_id,
            get_scoped_font_family,
        },
    },
    util::load_next_js_json_file,
};

pub mod font_fallback;
pub mod options;
pub mod request;
pub mod stylesheet;
pub mod util;

pub const GOOGLE_FONTS_STYLESHEET_URL: &str = "https://fonts.googleapis.com/css2";
// Always sending this user agent ensures consistent results from Google Fonts.
// Google Fonts will vary responses based on user agent, e.g. only returning
// references to certain font types for certain browsers.
static USER_AGENT_FOR_GOOGLE_FONTS: RcStr = rcstr!(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) \
     Chrome/104.0.0.0 Safari/537.36"
);

/// The google fonts plugin downloads fonts locally and transforms the url in the css into a
/// specific format that is then intercepted later. This is the prefix we use for the new url.
pub static GOOGLE_FONTS_INTERNAL_PREFIX: RcStr =
    rcstr!("@vercel/turbopack-next/internal/font/google/font");

#[turbo_tasks::value(transparent)]
#[derive(Deserialize)]
struct FontData(FxHashMap<RcStr, FontDataEntry>);

#[turbo_tasks::value(shared)]
pub(crate) struct NextFontGoogleReplacer {
    project_path: FileSystemPath,
}

#[turbo_tasks::value_impl]
impl NextFontGoogleReplacer {
    #[turbo_tasks::function]
    pub fn new(project_path: FileSystemPath) -> Vc<Self> {
        Self::cell(NextFontGoogleReplacer { project_path })
    }

    #[turbo_tasks::function]
    async fn import_map_result(&self, query: RcStr) -> Result<Vc<ImportMapResult>> {
        let request_hash = get_request_hash(&query);
        let qstr = qstring::QString::from(query.as_str());

        let font_data = load_font_data(self.project_path.clone());
        let options = font_options_from_query_map(query, font_data);

        let fallback = get_font_fallback(self.project_path.clone(), options);
        let properties = get_font_css_properties(options, fallback).await?;
        let js_asset = VirtualSource::new(
            next_js_file_path(rcstr!("internal/font/google"))
                .await?
                .join(&format!("{}.js", get_request_id(options.font_family().await?, request_hash)))?,
            AssetContent::file(FileContent::Content(
                formatdoc!(
                    r#"
                        import cssModule from "@vercel/turbopack-next/internal/font/google/cssmodule.module.css?{}";
                        const fontData = {{
                            className: cssModule.className,
                            style: {{
                                fontFamily: "{}",
                                {}{}
                            }},
                        }};

                        if (cssModule.variable != null) {{
                            fontData.variable = cssModule.variable;
                        }}

                        export default fontData;
                    "#,
                    // Pass along whichever options we received to the css handler
                    qstr,
                    properties.font_family.await?,
                    properties
                        .weight
                        .await?
                        .as_ref()
                        .map(|w| format!("fontWeight: {w},\n"))
                        .unwrap_or_else(|| "".to_owned()),
                    properties
                        .style
                        .await?
                        .as_ref()
                        .map(|s| format!("fontStyle: \"{s}\",\n"))
                        .unwrap_or_else(|| "".to_owned()),
                )
                .into(),
            )
            .cell()),
        ).to_resolved().await?;
        Ok(ImportMapResult::Result(
            ResolveResult::source(ResolvedVc::upcast(js_asset)).resolved_cell(),
        )
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for NextFontGoogleReplacer {
    #[turbo_tasks::function]
    fn replace(&self, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Ignore.cell()
    }

    /// Intercepts requests for `next/font/google/target.css` and returns a
    /// JavaScript object with a generated className from a referenced css
    /// module.
    #[turbo_tasks::function]
    async fn result(
        self: Vc<Self>,
        _context: FileSystemPath,
        request: Vc<Request>,
    ) -> Result<Vc<ImportMapResult>> {
        let request = &*request.await?;
        let Request::Module {
            module: _,
            path: _,
            query,
            fragment: _,
        } = request
        else {
            return Ok(ImportMapResult::NoEntry.cell());
        };

        let this = &*self.await?;
        if can_use_next_font(this.project_path.clone(), query).await? {
            Ok(self.import_map_result(query.clone()))
        } else {
            Ok(ImportMapResult::NoEntry.cell())
        }
    }
}

#[turbo_tasks::value(shared)]
pub struct NextFontGoogleCssModuleReplacer {
    project_path: FileSystemPath,
    execution_context: ResolvedVc<ExecutionContext>,
    next_mode: ResolvedVc<NextMode>,
    fetch_client: ResolvedVc<FetchClientConfig>,
}

#[turbo_tasks::value_impl]
impl NextFontGoogleCssModuleReplacer {
    #[turbo_tasks::function]
    pub fn new(
        project_path: FileSystemPath,
        execution_context: ResolvedVc<ExecutionContext>,
        next_mode: ResolvedVc<NextMode>,
        fetch_client: ResolvedVc<FetchClientConfig>,
    ) -> Vc<Self> {
        Self::cell(NextFontGoogleCssModuleReplacer {
            project_path,
            execution_context,
            next_mode,
            fetch_client,
        })
    }

    #[turbo_tasks::function]
    async fn import_map_result(&self, query: RcStr) -> Result<Vc<ImportMapResult>> {
        let request_hash = get_request_hash(&query);
        let font_data = load_font_data(self.project_path.clone());
        let options = font_options_from_query_map(query, font_data);
        let stylesheet_url = get_stylesheet_url_from_options(options, font_data)
            .owned()
            .await?;
        let font_family = options.font_family().await?;
        let scoped_font_family =
            get_scoped_font_family(FontFamilyType::WebFont, font_family.clone());
        let css_virtual_path = next_js_file_path(rcstr!("internal/font/google"))
            .await?
            .join(&format!(
                "/{}.module.css",
                get_request_id(font_family, request_hash)
            ))?;

        // When running Next.js integration tests, use the mock data available in
        // process.env.NEXT_FONT_GOOGLE_MOCKED_RESPONSES instead of making real
        // requests to Google Fonts.
        let env = Vc::upcast::<Box<dyn ProcessEnv>>(CommandLineProcessEnv::new());
        let mocked_responses_path = &*env
            .read(rcstr!("NEXT_FONT_GOOGLE_MOCKED_RESPONSES"))
            .await?;

        let stylesheet_str = mocked_responses_path
            .as_ref()
            .map_or_else(
                || {
                    fetch_real_stylesheet(
                        *self.fetch_client,
                        stylesheet_url.clone(),
                        css_virtual_path.clone(),
                    )
                    .boxed()
                },
                |p| get_mock_stylesheet(stylesheet_url.clone(), p, *self.execution_context).boxed(),
            )
            .await?;

        let font_fallbacks = get_font_fallback(self.project_path.clone(), options);
        let stylesheet = match stylesheet_str {
            Some(s) => Some(
                update_google_stylesheet(
                    s,
                    options,
                    scoped_font_family,
                    font_fallbacks.has_size_adjust(),
                )
                .owned()
                .await?,
            ),
            None => {
                let is_dev = matches!(*self.next_mode.await?, NextMode::Development);
                GoogleFontsFetchIssue {
                    path: css_virtual_path.clone(),
                    font_family: options.await?.font_family.clone(),
                    is_dev,
                }
                .resolved_cell()
                .emit();

                None
            }
        };

        let css_asset = VirtualSource::new(
            css_virtual_path,
            AssetContent::file(
                FileContent::Content(
                    build_stylesheet(
                        Vc::cell(stylesheet),
                        get_font_css_properties(options, font_fallbacks),
                        font_fallbacks,
                    )
                    .await?
                    .into(),
                )
                .cell(),
            ),
        )
        .to_resolved()
        .await?;

        Ok(ImportMapResult::Result(
            ResolveResult::source(ResolvedVc::upcast(css_asset)).resolved_cell(),
        )
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for NextFontGoogleCssModuleReplacer {
    #[turbo_tasks::function]
    fn replace(&self, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Ignore.cell()
    }

    /// Intercepts requests for the css module made by the virtual JavaScript
    /// asset generated by the above replacer. Returns a VirtualSource of a CSS
    /// Module containing font face definitions and exporting class names for
    /// the font and an optional css variable.
    #[turbo_tasks::function]
    async fn result(
        self: Vc<Self>,
        _context: FileSystemPath,
        request: Vc<Request>,
    ) -> Result<Vc<ImportMapResult>> {
        let request = &*request.await?;
        let Request::Module {
            module: _,
            path: _,
            query,
            fragment: _,
        } = request
        else {
            return Ok(ImportMapResult::NoEntry.cell());
        };

        Ok(self.import_map_result(query.clone()))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct NextFontGoogleFontFileOptions {
    pub url: String,
    pub ext: String,
    pub preload: bool,
    pub has_size_adjust: bool,
}

#[turbo_tasks::value(shared)]
pub struct NextFontGoogleFontFileReplacer {
    project_path: FileSystemPath,
    next_mode: ResolvedVc<NextMode>,
    fetch_client: ResolvedVc<FetchClientConfig>,
}

#[turbo_tasks::value_impl]
impl NextFontGoogleFontFileReplacer {
    #[turbo_tasks::function]
    pub fn new(
        project_path: FileSystemPath,
        next_mode: ResolvedVc<NextMode>,
        fetch_client: ResolvedVc<FetchClientConfig>,
    ) -> Vc<Self> {
        Self::cell(NextFontGoogleFontFileReplacer {
            project_path,
            next_mode,
            fetch_client,
        })
    }
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for NextFontGoogleFontFileReplacer {
    #[turbo_tasks::function]
    fn replace(&self, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Ignore.cell()
    }

    /// Intercepts requests for the font made by the CSS
    /// asset generated by the above replacer.
    /// Mainly here to rename the asset for the manifest.
    #[turbo_tasks::function]
    async fn result(
        &self,
        _context: FileSystemPath,
        request: Vc<Request>,
    ) -> Result<Vc<ImportMapResult>> {
        let request = &*request.await?;
        let Request::Module {
            module: _,
            path: _,
            query,
            fragment: _,
        } = request
        else {
            return Ok(ImportMapResult::NoEntry.cell());
        };

        let NextFontGoogleFontFileOptions {
            url,
            ext,
            preload,
            has_size_adjust: size_adjust,
        } = font_file_options_from_query_map(query)?;

        // remove dashes and dots as they might be used for the markers below.
        let mut name = format!("{:016x}", hash_xxh3_hash64(url.as_bytes()));
        if size_adjust {
            name.push_str("-s")
        }
        if preload {
            name.push_str(".p")
        }

        let font_virtual_path = next_js_file_path(rcstr!("internal/font/google"))
            .await?
            .join(&format!("/{name}.{ext}"))?;

        let font_source = GoogleFontFileSource {
            path: font_virtual_path,
            url: url.into(),
            next_mode: self.next_mode,
            fetch_client: self.fetch_client,
        }
        .resolved_cell();

        Ok(ImportMapResult::Result(
            ResolveResult::source(ResolvedVc::upcast(font_source)).resolved_cell(),
        )
        .cell())
    }
}

/// A font file on Google Fonts.
///
/// The file is only downloaded when its content is requested. Resolving (and with it the module
/// graph) doesn't need the content, so it doesn't have to wait for the download.
///
/// It would be better to start the download as soon as the font is resolved, without waiting for
/// it. But calling `content()` while resolving makes the download a child of the module graph, even
/// when it's not awaited, and strongly consistent reads of the module graph (e.g. in
/// `compute_async_module_info`) wait for all of its children. Starting early only helps if the
/// download is attached to a different parent, outside of the module graph.
#[turbo_tasks::value]
struct GoogleFontFileSource {
    path: FileSystemPath,
    url: RcStr,
    next_mode: ResolvedVc<NextMode>,
    fetch_client: ResolvedVc<FetchClientConfig>,
}

#[turbo_tasks::value_impl]
impl Source for GoogleFontFileSource {
    #[turbo_tasks::function]
    fn ident(&self) -> Vc<AssetIdent> {
        AssetIdent::from_path(self.path.clone()).into_vc()
    }

    #[turbo_tasks::function]
    fn description(&self) -> Vc<RcStr> {
        Vc::cell(format!("Google Fonts file {}", self.url).into())
    }
}

#[turbo_tasks::value_impl]
impl Asset for GoogleFontFileSource {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        // Like the stylesheet fetch, a failure fails `next build` and only warns in `next dev`,
        // where an empty file lets the browser fall back to the next font in the stack.
        let severity = if matches!(*self.next_mode.await?, NextMode::Development) {
            IssueSeverity::Warning
        } else {
            IssueSeverity::Error
        };
        // doesn't seem ideal to download the font into a string, but probably doesn't
        // really matter either.
        let font: File = match fetch_from_google_fonts(
            *self.fetch_client,
            self.url.clone(),
            self.path.clone(),
            severity,
        )
        .await?
        {
            Some(font) => font.await?.0.as_slice().into(),
            None => File::from(Vec::new()),
        };

        Ok(AssetContent::file(FileContent::Content(font).cell()))
    }
}

#[turbo_tasks::function]
async fn load_font_data(project_root: FileSystemPath) -> Result<Vc<FontData>> {
    let data: FontData = load_next_js_json_file(
        project_root,
        rcstr!("dist/compiled/@next/font/dist/google/font-data.json"),
    )
    .await?;

    Ok(data.cell())
}

/// Updates references to the unscoped font family from Google to use scoped
/// font family names.
#[turbo_tasks::function]
async fn update_google_stylesheet(
    stylesheet: Vc<RcStr>,
    options: Vc<NextFontGoogleOptions>,
    scoped_font_family: RcStr,
    has_size_adjust: Vc<bool>,
) -> Result<Vc<RcStr>> {
    let options = &*options.await?;

    // Update font-family definitions to the scoped name
    // TODO: Do this more resiliently, e.g. transforming an swc ast
    let mut stylesheet = stylesheet.await?.replace(
        &format!("font-family: '{}';", options.font_family),
        &format!("font-family: '{scoped_font_family}';"),
    );

    let font_files = find_font_files_in_css(
        &stylesheet,
        if options.preload {
            options.subsets.as_deref().unwrap_or_default()
        } else {
            Default::default()
        },
    );

    let has_size_adjust = *has_size_adjust.await?;

    for FontFile {
        font_url,
        ext,
        preload,
    } in font_files
    {
        let query = NextFontGoogleFontFileOptions {
            url: font_url.clone(),
            ext,
            preload,
            has_size_adjust,
        };
        let query_str = font_file_options_to_query(&query)?;

        stylesheet = stylesheet.replace(
            &font_url,
            &format!("{GOOGLE_FONTS_INTERNAL_PREFIX}?{query_str}"),
        )
    }

    Ok(Vc::cell(stylesheet.into()))
}

#[derive(Debug, PartialEq, Eq)]
struct FontFile {
    font_url: String,
    ext: String,
    preload: bool,
}

// https://github.com/vercel/next.js/blob/b95e45a5112e9f65e939eac9445ef550db072ea7/packages/font/src/google/find-font-files-in-css.ts
fn find_font_files_in_css(css: &str, subsets_to_preload: &[RcStr]) -> Vec<FontFile> {
    let mut font_files: Vec<FontFile> = Vec::new();
    let mut current_subset = "";

    for line in css.lines() {
        static COMMENT_RE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"/\* (.+?) \*/"#).unwrap());
        if let Some(new_subset) = COMMENT_RE.captures(line).and_then(|c| c.get(1)) {
            current_subset = new_subset.as_str();
            continue;
        }

        static FONT_URL_RE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"src: url\((.+?)\)"#).unwrap());
        let Some(font_url) = FONT_URL_RE.captures(line).and_then(|c| c.get(1)) else {
            continue;
        };
        let font_url = font_url.as_str();

        if font_files.iter().any(|file| file.font_url == font_url) {
            continue;
        }

        // Google sometimes serves extensionless /l/font?kit=... URLs. Resolve
        // the type from the pathname or CSS hint, falling back to WOFF2 for the
        // Chrome user agent used by our fetches.
        let pathname = font_url.split(['?', '#']).next().unwrap_or(font_url);
        static FONT_EXT_RE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"\.(woff|woff2|eot|ttf|otf)$"#).unwrap());
        static FONT_FORMAT_RE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"format\(['\"](.+?)['\"]\)"#).unwrap());
        let format = FONT_FORMAT_RE.captures(line);
        let format_ext = match format.as_ref().and_then(|c| c.get(1)).map(|m| m.as_str()) {
            Some("woff") => "woff",
            Some("truetype") => "ttf",
            Some("opentype") => "otf",
            Some("embedded-opentype") => "eot",
            _ => "woff2",
        };
        let extension = FONT_EXT_RE.captures(pathname);
        let ext = extension
            .as_ref()
            .and_then(|c| c.get(1))
            .map_or(format_ext, |m| m.as_str());

        font_files.push(FontFile {
            font_url: font_url.to_string(),
            ext: ext.to_string(),
            preload: subsets_to_preload
                .iter()
                .any(|subset| subset == current_subset),
        });
    }

    font_files
}

#[turbo_tasks::function]
async fn get_stylesheet_url_from_options(
    options: Vc<NextFontGoogleOptions>,
    font_data: Vc<FontData>,
) -> Result<Vc<RcStr>> {
    #[allow(unused_mut, unused_assignments)] // This is used in test environments
    let mut css_url: Option<String> = None;
    #[cfg(debug_assertions)]
    {
        use turbo_tasks_env::{CommandLineProcessEnv, ProcessEnv};

        let env = CommandLineProcessEnv::new();
        if let Some(url) = &*env.read(rcstr!("TURBOPACK_TEST_ONLY_MOCK_SERVER")).await? {
            css_url = Some(format!("{url}/css2"));
        }
    }

    let options = options.await?;
    Ok(Vc::cell(
        get_stylesheet_url(
            css_url.as_deref().unwrap_or(GOOGLE_FONTS_STYLESHEET_URL),
            &options.font_family,
            &get_font_axes(
                &*font_data.await?,
                &options.font_family,
                &options.weights,
                &options.styles,
                &options.selected_variable_axes,
            )?,
            &options.display,
        )?
        .into(),
    ))
}

#[turbo_tasks::function]
async fn get_font_css_properties(
    options_vc: Vc<NextFontGoogleOptions>,
    font_fallbacks: Vc<FontFallbacks>,
) -> Result<Vc<FontCssProperties>> {
    let options = &*options_vc.await?;
    let scoped_font_family =
        get_scoped_font_family(FontFamilyType::WebFont, options_vc.font_family().await?);

    let mut font_families = vec![format!("'{}'", scoped_font_family.clone()).into()];
    for font_fallback in &*font_fallbacks.await? {
        match &*font_fallback.await? {
            FontFallback::Manual(fonts) => {
                font_families.extend_from_slice(fonts);
            }
            FontFallback::Automatic(fallback) => {
                font_families.push(format!("'{}'", fallback.scoped_font_family).into());
            }
            FontFallback::Error => {}
        }
    }

    Ok(FontCssProperties::cell(FontCssProperties {
        font_family: ResolvedVc::cell(font_families.join(", ").into()),
        weight: ResolvedVc::cell(match &options.weights {
            FontWeights::Variable => None,
            FontWeights::Fixed(weights) => {
                if weights.len() > 1 {
                    // Don't set a rule for weight if multiple are requested
                    None
                } else {
                    weights.first().map(|w| w.to_string().into())
                }
            }
        }),
        style: ResolvedVc::cell(if options.styles.len() > 1 {
            // Don't set a rule for style if multiple are requested
            None
        } else {
            options.styles.first().cloned()
        }),
        variable: ResolvedVc::cell(options.variable.clone()),
    }))
}

#[turbo_tasks::function]
async fn font_options_from_query_map(
    query: RcStr,
    font_data: Vc<FontData>,
) -> Result<Vc<NextFontGoogleOptions>> {
    let query_map = qstring::QString::from(query.as_str());

    if query_map.len() != 1 {
        bail!("next/font/google queries must have exactly one entry");
    }

    let Some((json, _)) = query_map.into_iter().next() else {
        bail!("Expected one entry");
    };

    let options =
        options_from_request(&parse_json_with_source_context(&json)?, &*font_data.await?)?;
    Ok(NextFontGoogleOptions::new(options))
}
fn font_file_options_to_query(options: &NextFontGoogleFontFileOptions) -> Result<String> {
    // Encode the JSON as a single query key. Parsing JSON as a query would
    // split font URL parameters at '&'; QString's encoder also leaves '%' and
    // '#' unescaped, so use a complete percent-encoding set here.
    Ok(utf8_percent_encode(&serde_json::to_string(options)?, NON_ALPHANUMERIC).to_string())
}

fn font_file_options_from_query_map(query: &RcStr) -> Result<NextFontGoogleFontFileOptions> {
    let query_map = qstring::QString::from(query.as_str());

    if query_map.len() != 1 {
        bail!("next/font/google queries have exactly one entry");
    }

    let Some((json, _)) = query_map.into_iter().next() else {
        bail!("Expected one entry");
    };

    parse_json_with_source_context(&json)
}

async fn fetch_real_stylesheet(
    fetch_client: Vc<FetchClientConfig>,
    stylesheet_url: RcStr,
    css_virtual_path: FileSystemPath,
) -> Result<Option<Vc<RcStr>>> {
    // The caller reports a failed stylesheet through GoogleFontsFetchIssue.
    let body = fetch_from_google_fonts(
        fetch_client,
        stylesheet_url,
        css_virtual_path,
        IssueSeverity::Warning,
    )
    .await?;

    Ok(body.map(|body| body.to_string()))
}

async fn fetch_from_google_fonts(
    fetch_client: Vc<FetchClientConfig>,
    url: RcStr,
    virtual_path: FileSystemPath,
    severity: IssueSeverity,
) -> Result<Option<Vc<HttpResponseBody>>> {
    let result = fetch_client
        .fetch(url, Some(USER_AGENT_FOR_GOOGLE_FONTS.clone()))
        .await?;

    Ok(match *result {
        Ok(r) => Some(*r.await?.body),
        Err(err) => {
            err.to_issue(severity, virtual_path)
                .to_resolved()
                .await?
                .emit();

            None
        }
    })
}

async fn get_mock_stylesheet(
    stylesheet_url: RcStr,
    mocked_responses_path: &str,
    execution_context: Vc<ExecutionContext>,
) -> Result<Option<Vc<RcStr>>> {
    let response_path = Path::new(&mocked_responses_path);
    let mock_fs = Vc::upcast::<Box<dyn FileSystem>>(DiskFileSystem::new(
        rcstr!("mock"),
        Vc::cell(
            response_path
                .parent()
                .context("Must be valid path")?
                .to_str()
                .context("Must exist")?
                .into(),
        ),
    ));

    let ExecutionContext {
        env,
        project_path: _,
        chunking_context,
        node_backend,
    } = *execution_context.await?;
    let asset_context = node_evaluate_asset_context(
        execution_context,
        None,
        None,
        Layer::new(rcstr!("next_font")),
        false,
    );
    let loader_path = mock_fs.root().await?.join("loader.js")?;
    let loader_source = Vc::upcast(VirtualSource::new(
        loader_path.clone(),
        AssetContent::file(
            FileContent::Content(File::from(format!(
                "import data from './{}'; export default function load() {{ return data; }};",
                response_path
                    .file_name()
                    .context("Must exist")?
                    .to_string_lossy(),
            )))
            .cell(),
        ),
    ));
    let mocked_response_asset = asset_context
        .process(
            loader_source,
            ReferenceType::Internal(InnerAssets::empty().to_resolved().await?),
        )
        .module();

    let entries = get_evaluate_entries(mocked_response_asset, asset_context, *node_backend, None);
    let module_graph = ModuleGraph::from_graphs(
        vec![SingleModuleGraph::new_with_entries(
            entries.graph_entries().to_resolved().await?,
            ModuleGraphOptions::default(),
        )],
        None,
    );
    let module_graph = module_graph.connect();

    let root = mock_fs.root().owned().await?;
    let val = evaluate(
        entries,
        root,
        *env,
        *node_backend,
        loader_source,
        *chunking_context,
        module_graph,
        vec![],
        Completion::immutable(),
        should_debug("next_font::google"),
    )
    .await?;

    match &*val {
        Some(val) => {
            let val: FxHashMap<RcStr, Option<RcStr>> = parse_json_with_source_context(val)?;
            Ok(val
                .get(&stylesheet_url)
                .context("url not found")?
                .clone()
                .map(Vc::cell))
        }
        _ => {
            panic!("Unexpected error evaluating JS")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        FontFile, NextFontGoogleFontFileOptions, find_font_files_in_css,
        font_file_options_from_query_map, font_file_options_to_query,
    };

    #[test]
    fn font_extensions() {
        for (url, format, ext) in [
            (
                "https://fonts.gstatic.com/l/font?kit=a=b&skey=c&v=v20",
                "format('woff2')",
                "woff2",
            ),
            (
                "https://fonts.gstatic.com/l/font?kit=a%2Bb&skey=c",
                "format(\"woff\")",
                "woff",
            ),
            (
                "https://fonts.gstatic.com/l/font",
                "format('truetype')",
                "ttf",
            ),
            (
                "https://fonts.gstatic.com/l/font",
                "format('opentype')",
                "otf",
            ),
            (
                "https://fonts.gstatic.com/l/font",
                "format('embedded-opentype')",
                "eot",
            ),
            ("https://fonts.gstatic.com/l/font", "", "woff2"),
            (
                "https://fonts.gstatic.com/l/font",
                "format('unknown')",
                "woff2",
            ),
            (
                "https://fonts.gstatic.com/s/font.ttf?kit=a&v=1#font",
                "format('woff2')",
                "ttf",
            ),
            (
                "https://fonts.gstatic.com/l/font?kit=a.woff",
                "format('woff2')",
                "woff2",
            ),
            (
                "https://fonts.gstatic.com/s/font.woff2",
                "format('woff2')",
                "woff2",
            ),
        ] {
            let css = format!(
                "/* latin */\n@font-face {{\n  src: url({url}) {format};\n}}\n@font-face {{\n  \
                 src: url({url}) {format};\n}}"
            );
            let expected = FontFile {
                font_url: url.to_string(),
                ext: ext.to_string(),
                preload: true,
            };
            assert_eq!(
                find_font_files_in_css(&css, &["latin".into()]),
                vec![expected]
            );
            assert!(!find_font_files_in_css(&css, &[])[0].preload);
        }
    }

    #[test]
    fn font_file_query_round_trip() {
        for url in [
            "https://fonts.gstatic.com/s/font.woff2",
            "https://fonts.gstatic.com/l/font?kit=a=b&skey=c&v=v20",
            "https://fonts.gstatic.com/l/font?kit=a%2Bb%25c+d&skey=c#font",
        ] {
            for preload in [false, true] {
                for has_size_adjust in [false, true] {
                    let options = NextFontGoogleFontFileOptions {
                        url: url.to_string(),
                        ext: "woff2".to_string(),
                        preload,
                        has_size_adjust,
                    };
                    let query = font_file_options_to_query(&options).unwrap();
                    let decoded = font_file_options_from_query_map(&query.into()).unwrap();
                    assert_eq!(decoded.url, options.url);
                    assert_eq!(decoded.ext, options.ext);
                    assert_eq!(decoded.preload, preload);
                    assert_eq!(decoded.has_size_adjust, has_size_adjust);
                }
            }
        }
    }
}
