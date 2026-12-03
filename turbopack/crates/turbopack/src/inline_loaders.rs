use std::path::Path;

use anyhow::{Context, Result};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{DiskFileSystem, FileSystemPath};
use turbopack_core::{
    asset::{Asset, AssetContent},
    context::ProcessResult,
    file_source::FileSource,
    ident::AssetIdent,
    loader::{
        WebpackLoaderItem, WebpackLoaderItems, parse_inline_loader_request, split_inline_loader,
        split_inline_resource,
    },
    reference_type::ReferenceType,
    resolve::{
        ResolveResult, ResolveResultItem,
        node::node_cjs_resolve_options,
        options::{
            ConditionValue, ResolutionConditions, ResolveInPackage, ResolveIntoPackage,
            ResolveOptions,
        },
        parse::Request,
        pattern::Pattern,
        resolve,
    },
    source::Source,
    source_transform::SourceTransform,
};
use turbopack_node::transforms::webpack::WebpackLoaders;

use crate::{
    ModuleAssetContext,
    module_options::{ModuleOptions, module_rule::ModuleRuleEffect, webpack_loaders_transform},
};

/// A resolved resource with a loader chain supplied by the importing request. Keep this separate
/// from virtual sources: configured rules still match the real resource, including its content.
#[turbo_tasks::value]
pub(crate) struct InlineLoaderSource {
    source: ResolvedVc<Box<dyn Source>>,
    loaders: ResolvedVc<WebpackLoaderItems>,
    skip_configured_loaders: bool,
    rename_as: Option<RcStr>,
}

#[turbo_tasks::value_impl]
impl InlineLoaderSource {
    #[turbo_tasks::function]
    fn new(
        source: ResolvedVc<Box<dyn Source>>,
        loaders: ResolvedVc<WebpackLoaderItems>,
        skip_configured_loaders: bool,
        rename_as: Option<RcStr>,
    ) -> Vc<Self> {
        Self {
            source,
            loaders,
            skip_configured_loaders,
            rename_as,
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl Asset for InlineLoaderSource {
    #[turbo_tasks::function]
    fn content(&self) -> Vc<AssetContent> {
        self.source.content()
    }
}

#[turbo_tasks::value_impl]
impl Source for InlineLoaderSource {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let loaders = self.loaders.await?;
        let modifier = format!(
            "inline loaders {}{}",
            if self.skip_configured_loaders {
                "!!"
            } else {
                ""
            },
            serde_json::to_string(&*loaders)?,
        );
        let mut ident = self
            .source
            .ident()
            .owned()
            .await?
            .with_modifier(modifier.into());
        if let Some(rename_as) = &self.rename_as {
            ident = ident.rename_as(rename_as);
        }
        Ok(ident.into_vc())
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        Ok(Vc::cell(
            format!("inline loaders for {}", self.source.description().await?).into(),
        ))
    }
}

/// Marks a source whose loaders have already run for an inline loader request, so that
/// processing it, possibly after a transition into another context, doesn't apply configured
/// loaders again. It keeps the identity of the wrapped source.
#[turbo_tasks::value]
pub(crate) struct ConfiguredLoadersApplied {
    pub(crate) source: ResolvedVc<Box<dyn Source>>,
}

#[turbo_tasks::value_impl]
impl ConfiguredLoadersApplied {
    #[turbo_tasks::function]
    pub(crate) fn new(source: ResolvedVc<Box<dyn Source>>) -> Vc<Self> {
        Self { source }.cell()
    }
}

#[turbo_tasks::value_impl]
impl Asset for ConfiguredLoadersApplied {
    #[turbo_tasks::function]
    fn content(&self) -> Vc<AssetContent> {
        self.source.content()
    }
}

#[turbo_tasks::value_impl]
impl Source for ConfiguredLoadersApplied {
    #[turbo_tasks::function]
    fn ident(&self) -> Vc<AssetIdent> {
        self.source.ident()
    }

    #[turbo_tasks::function]
    fn description(&self) -> Vc<RcStr> {
        self.source.description()
    }
}

/// Converts an absolute filesystem path to a request relative to `lookup_path`. Returns `None`
/// for an absolute path that can't be reached from `lookup_path`, which callers report as
/// unresolved so that the reference's error mode (e.g. an optional `require`) applies.
async fn relative_to_lookup_path(
    lookup_path: &FileSystemPath,
    path: &str,
) -> Result<Option<RcStr>> {
    if !Path::new(path).is_absolute() {
        return Ok(Some(path.into()));
    }
    let Some(fs) = ResolvedVc::try_downcast_type::<DiskFileSystem>(lookup_path.fs) else {
        return Ok(None);
    };
    let Some(target) = fs
        .await?
        .try_from_sys_path_across_roots(fs, Path::new(path), lookup_path)
        .await?
    else {
        return Ok(None);
    };
    Ok(lookup_path.get_relative_request_to(&target))
}

/// Builds the request for an inline loader or resource whose path has already been split from
/// its query and fragment, so any `?` or `#` left in the path is part of a file name.
async fn path_request(
    lookup_path: &FileSystemPath,
    path: &str,
    query: RcStr,
    fragment: RcStr,
) -> Result<Option<Vc<Request>>> {
    let Some(path) = relative_to_lookup_path(lookup_path, path).await? else {
        return Ok(None);
    };
    let request = Request::parse_string(path);
    let literal = |path: &Pattern, query: &RcStr, fragment: &RcStr| {
        let mut path = path.clone();
        path.push(Pattern::Constant(format!("{query}{fragment}").into()));
        path
    };
    Ok(Some(match &*request.await? {
        Request::Relative {
            path,
            force_in_lookup_dir,
            query: path_query,
            fragment: path_fragment,
        } => Request::relative(
            literal(path, path_query, path_fragment),
            query,
            fragment,
            *force_in_lookup_dir,
        ),
        Request::Module {
            module,
            path,
            query: path_query,
            fragment: path_fragment,
        } => Request::module(
            module.clone(),
            literal(path, path_query, path_fragment),
            query,
            fragment,
        ),
        _ => request.with_query(query).with_fragment(fragment),
    }))
}

fn unresolved(affecting_sources: Vec<ResolvedVc<Box<dyn Source>>>) -> Vc<ResolveResult> {
    ResolveResult {
        primary: Default::default(),
        affecting_sources: affecting_sources.into_boxed_slice(),
    }
    .cell()
}

pub(crate) async fn resolve_inline_request(
    asset_context: Vc<ModuleAssetContext>,
    origin: FileSystemPath,
    request: Vc<Request>,
    options: Vc<ResolveOptions>,
    reference_type: &ReferenceType,
) -> Result<Option<Vc<ResolveResult>>> {
    if !matches!(
        reference_type,
        ReferenceType::EcmaScriptModules(_) | ReferenceType::CommonJs(_)
    ) {
        return Ok(None);
    }
    let Some(raw) = request.await?.raw_request() else {
        return Ok(None);
    };
    let Some((skip_configured_loaders, loader_requests, resource)) =
        parse_inline_loader_request(&raw)
    else {
        return Ok(None);
    };
    let module_options = asset_context.await?.module_options_context.await?;
    if module_options.enable_webpack_loaders.is_none() {
        return Ok(None);
    }
    let parent = origin.parent();
    let execution_context = module_options
        .execution_context
        .context("Inline loaders require an execution context")?;
    let project = execution_context.await?.project_path.clone();
    let mut loaders = Vec::with_capacity(loader_requests.len());
    let mut affecting_sources = Vec::new();
    for loader in loader_requests {
        let (path, options) = split_inline_loader(loader);
        let Some(loader_request) =
            path_request(&parent, &path, RcStr::default(), RcStr::default()).await?
        else {
            return Ok(Some(unresolved(affecting_sources)));
        };
        let resolved = resolve(
            parent.clone(),
            ReferenceType::Loader,
            loader_request,
            loader_resolve_options(),
        )
        .await?;
        affecting_sources.extend(resolved.affecting_sources.iter().copied());
        // Preserve lookup dependencies and let the caller handle optional requires.
        let Some(source) = resolved.first_source() else {
            return Ok(Some(unresolved(affecting_sources)));
        };
        let Some(path) = project.get_relative_request_to(&source.ident().await?.path) else {
            return Ok(Some(unresolved(affecting_sources)));
        };
        // The loader runner splits the loader at the first unescaped `?`.
        let path = path.replace('?', "\0?");
        loaders.push(WebpackLoaderItem {
            loader: format!("{path}{options}").into(),
            options: Default::default(),
        });
    }
    let has_inline_loaders = !loaders.is_empty();
    let loaders = loader_items(loaders).to_resolved().await?;
    let (path, query, fragment) = split_inline_resource(resource);
    let query = RcStr::from(query);
    let fragment = RcStr::from(fragment);
    let Some(resource) = path_request(&parent, &path, query.clone(), fragment.clone()).await?
    else {
        return Ok(Some(unresolved(affecting_sources)));
    };
    let result = resolve(parent, reference_type.clone(), resource, options)
        .owned()
        .await?;
    let mut primary = Vec::with_capacity(result.primary.len());
    for (key, item) in result.primary.into_vec() {
        let item = match item {
            // Inline loaders must transform package sources, even when normally externalized.
            ResolveResultItem::External {
                target: Some(path), ..
            } if has_inline_loaders => ResolveResultItem::Source(ResolvedVc::upcast(
                FileSource::new_with_query_and_fragment(path, query.clone(), fragment.clone())
                    .to_resolved()
                    .await?,
            )),
            // There is no source to run the loaders on.
            ResolveResultItem::External { target: None, .. } if has_inline_loaders => continue,
            item => item,
        };
        let item = if let ResolveResultItem::Source(source) = item {
            ResolveResultItem::Source(ResolvedVc::upcast(
                InlineLoaderSource::new(*source, *loaders, skip_configured_loaders, None)
                    .to_resolved()
                    .await?,
            ))
        } else {
            item
        };
        primary.push((key, item));
    }
    Ok(Some(
        ResolveResult {
            primary: primary.into_boxed_slice(),
            affecting_sources: result
                .affecting_sources
                .into_iter()
                .chain(affecting_sources)
                .collect(),
        }
        .cell(),
    ))
}

#[turbo_tasks::value_impl]
impl InlineLoaderSource {
    #[turbo_tasks::function]
    pub(crate) async fn process(
        self: ResolvedVc<Self>,
        asset_context: Vc<ModuleAssetContext>,
        reference_type: ReferenceType,
    ) -> Result<Vc<ProcessResult>> {
        let this = self.await?;
        let source = this.source;
        let path = source.ident().await?.path.clone();
        let options = ModuleOptions::new(
            path.parent(),
            asset_context.module_options_context(),
            asset_context.resolve_options_context(),
        )
        .await?;
        let mut loaders = this.loaders.await?.to_vec();
        // Inline loaders run after configured ones, so their output type wins over a rule's `as`.
        let has_inline_loaders = !loaders.is_empty();
        let mut configured_loaders = Vec::new();
        let mut rename_as = None;
        // Walk the rules like `process_default_internal`: it stops at a module type, and after a
        // rename it starts over with the new name, so no further rule for this name applies.
        'rules: for rule in &options.rules {
            if !rule.matches(source, &path, &reference_type).await? {
                continue;
            }
            let mut renamed = false;
            for effect in rule.effects() {
                match effect {
                    ModuleRuleEffect::SourceTransforms(transforms) => {
                        for transform in transforms.await?.iter() {
                            let Some(transform) =
                                ResolvedVc::try_downcast_type::<WebpackLoaders>(*transform)
                            else {
                                continue;
                            };
                            if !this.skip_configured_loaders {
                                configured_loaders.push(transform.loaders().await?);
                            }
                            if let Some(rule_rename_as) = &*transform.rename_as().await? {
                                renamed = true;
                                if !has_inline_loaders {
                                    rename_as = Some(rule_rename_as.clone());
                                }
                            }
                        }
                    }
                    ModuleRuleEffect::ModuleType(_) => break 'rules,
                    ModuleRuleEffect::Ignore => return Ok(ProcessResult::Ignore.cell()),
                    _ => {}
                }
            }
            if renamed {
                break;
            }
        }
        // Configured transforms run in rule order, but a loader chain runs right to left.
        // Reverse the groups without reversing the loaders within each group.
        for configured in configured_loaders.into_iter().rev() {
            loaders.extend(configured.iter().cloned());
        }
        let source: ResolvedVc<Box<dyn Source>> = if loaders.is_empty() {
            // Suppression removes loaders, not the rule's output type/extension.
            if rename_as.is_some() {
                ResolvedVc::upcast(
                    Self::new(
                        *this.source,
                        *this.loaders,
                        this.skip_configured_loaders,
                        rename_as,
                    )
                    .to_resolved()
                    .await?,
                )
            } else {
                ResolvedVc::upcast(self)
            }
        } else {
            let module_options = asset_context.module_options_context().await?;
            let webpack_options = module_options
                .enable_webpack_loaders
                .context("Inline loaders require webpack loaders to be enabled")?
                .await?;
            let execution_context = module_options
                .execution_context
                .context("Inline loaders require an execution context")?;
            let transform = webpack_loaders_transform(
                execution_context,
                &webpack_options,
                Some(path.parent()),
                loader_items(loaders),
                // Keep .cjs resources CommonJS. Other loader output defaults to JavaScript,
                // even for a CSS or text resource.
                rename_as.or(Some(match path.extension() {
                    Some("cjs") => rcstr!("*.cjs"),
                    _ => rcstr!("*.js"),
                })),
                asset_context.resolve_options_context(),
                module_options.ecmascript.source_map_generation_options.full,
            )?;
            transform
                .transform(*ResolvedVc::upcast(self), Vc::upcast(asset_context))
                .to_resolved()
                .await?
        };
        // Like a rename by a configured loader, the result may match a transition rule.
        Box::pin(asset_context.process_with_transition_rules(
            ResolvedVc::upcast(ConfiguredLoadersApplied::new(*source).to_resolved().await?),
            reference_type,
        ))
        .await
    }
}

#[turbo_tasks::function]
async fn loader_resolve_options() -> Result<Vc<ResolveOptions>> {
    let conditions: ResolutionConditions = [
        (rcstr!("loader"), ConditionValue::Set),
        (rcstr!("require"), ConditionValue::Set),
        (rcstr!("node"), ConditionValue::Set),
    ]
    .into();
    Ok(ResolveOptions {
        extensions: vec![rcstr!(".js")],
        into_package: vec![
            ResolveIntoPackage::ExportsField {
                conditions: conditions.clone(),
                unspecified_conditions: ConditionValue::Unset,
            },
            ResolveIntoPackage::MainField {
                field: rcstr!("loader"),
            },
            ResolveIntoPackage::MainField {
                field: rcstr!("main"),
            },
        ],
        in_package: vec![ResolveInPackage::ImportsField {
            conditions,
            unspecified_conditions: ConditionValue::Unset,
        }],
        ..node_cjs_resolve_options().owned().await?
    }
    .cell())
}

#[turbo_tasks::function]
fn loader_items(loaders: Vec<WebpackLoaderItem>) -> Vc<WebpackLoaderItems> {
    WebpackLoaderItems(loaders).cell()
}
