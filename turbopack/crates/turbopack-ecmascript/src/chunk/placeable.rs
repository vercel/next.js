use anyhow::Result;
use async_trait::async_trait;
use either::Either;
use itertools::Itertools;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{PrettyPrintError, ResolvedVc, TryJoinIterExt, Vc};
use turbo_tasks_fs::{
    FileJsonContent, FileSystemPath,
    glob::{Glob, GlobOptions},
};
use turbopack_core::{
    asset::Asset,
    chunk::{AsyncModuleInfo, ChunkableModule, ChunkingContext},
    file_source::FileSource,
    ident::AssetIdent,
    issue::{Issue, IssueExt, IssueSeverity, IssueSource, IssueStage, StyledString},
    module::Module,
    module_graph::ModuleGraph,
    output::{OutputAssets, OutputAssetsWithReferenced},
    reference::ModuleReference,
    resolve::{FindContextFileResult, find_context_file, package_json},
};

use crate::{
    chunk::EcmascriptChunkItemContent,
    references::{
        async_module::OptionAsyncModule,
        esm::{EsmExport, EsmExports},
    },
};

#[turbo_tasks::value_trait]
pub trait EcmascriptChunkPlaceable: ChunkableModule + Module {
    #[turbo_tasks::function]
    fn get_exports(self: Vc<Self>) -> Vc<EcmascriptExports>;
    #[turbo_tasks::function]
    fn get_async_module(self: Vc<Self>) -> Vc<OptionAsyncModule> {
        Vc::cell(None)
    }

    /// What calls of this module's CommonJS exports can rely on about `this`, from the module's
    /// own analysis. `None` when nothing is known, in particular for any module that isn't
    /// CommonJS.
    #[turbo_tasks::function]
    fn cjs_export_this_info(self: Vc<Self>) -> Vc<OptionCjsExportThisInfo> {
        Vc::cell(None)
    }

    /// Generate chunk item content directly on the module.
    /// This replaces the need for separate ChunkItem wrapper structs.
    /// The `estimated` parameter is used during size estimation - when true, implementations
    /// should avoid calling chunking context APIs that would cause cycles.
    #[turbo_tasks::function]
    fn chunk_item_content(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        _async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Vc<EcmascriptChunkItemContent>;

    /// See [`ChunkItem::content_ident`]
    ///
    /// [`ChunkItem::content_ident`]: turbopack_core::chunk::ChunkItem::content_ident
    #[turbo_tasks::function]
    fn chunk_item_content_ident(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
    ) -> Vc<AssetIdent> {
        self.ident()
    }

    /// Returns output assets that this chunk item depends on.
    /// Override this for modules that reference static assets, manifests, etc.
    #[turbo_tasks::function]
    fn chunk_item_output_assets(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
    ) -> Vc<OutputAssetsWithReferenced> {
        OutputAssetsWithReferenced::from_assets(OutputAssets::empty())
    }
}

#[turbo_tasks::value]
enum SideEffectsValue {
    None,
    Constant(bool),
    Glob(ResolvedVc<Glob>),
}

#[turbo_tasks::function]
async fn side_effects_from_package_json(
    package_json: FileSystemPath,
) -> Result<Vc<SideEffectsValue>> {
    let package_json_file = FileSource::new(package_json).to_resolved().await?;
    let package_json = &*package_json_file.content().parse_json().await?;
    if let FileJsonContent::Content(content) = package_json
        && let Some(side_effects) = content.get("sideEffects")
    {
        if let Some(side_effects) = side_effects.as_bool() {
            return Ok(SideEffectsValue::Constant(side_effects).cell());
        } else if let Some(side_effects) = side_effects.as_array() {
            let (globs, issues): (Vec<_>, Vec<_>) = side_effects
                .iter()
                .map(|side_effect| {
                    if let Some(side_effect) = side_effect.as_str() {
                        if side_effect.contains('/') {
                            Either::Left(Glob::new(
                                side_effect.strip_prefix("./").unwrap_or(side_effect).into(),
                                GlobOptions::default(),
                            ))
                        } else {
                            Either::Left(Glob::new(
                                format!("**/{side_effect}").into(),
                                GlobOptions::default(),
                            ))
                        }
                    } else {
                        Either::Right(SideEffectsInPackageJsonIssue {
                            // TODO(PACK-4879): This should point at the buggy element
                            source: IssueSource::from_source_only(ResolvedVc::upcast(
                                package_json_file,
                            )),
                            description: Some(StyledString::Text(
                                format!(
                                    "Each element in sideEffects must be a string, but found \
                                     {side_effect:?}"
                                )
                                .into(),
                            )),
                        })
                    }
                })
                .map(async |glob| {
                    Ok(match glob {
                        Either::Left(glob) => {
                            match glob.to_resolved().await {
                                Ok(glob) => Either::Left(*glob),
                                Err(err) => {
                                    Either::Right(SideEffectsInPackageJsonIssue {
                                        // TODO(PACK-4879): This should point at the buggy glob
                                        source: IssueSource::from_source_only(ResolvedVc::upcast(
                                            package_json_file,
                                        )),
                                        description: Some(StyledString::Text(
                                            format!(
                                                "Invalid glob in sideEffects: {}",
                                                PrettyPrintError(&err)
                                            )
                                            .into(),
                                        )),
                                    })
                                }
                            }
                        }
                        Either::Right(_) => glob,
                    })
                })
                .try_join()
                .await?
                .into_iter()
                .partition_map(|either| either);

            for issue in issues {
                issue.resolved_cell().emit();
            }

            return Ok(
                SideEffectsValue::Glob(Glob::alternatives(globs).to_resolved().await?).cell(),
            );
        } else {
            SideEffectsInPackageJsonIssue {
                // TODO(PACK-4879): This should point at the buggy value
                source: IssueSource::from_source_only(ResolvedVc::upcast(package_json_file)),
                description: Some(StyledString::Text(
                    format!(
                        "sideEffects must be a boolean or an array, but found {side_effects:?}"
                    )
                    .into(),
                )),
            }
            .resolved_cell()
            .emit();
        }
    }
    Ok(SideEffectsValue::None.cell())
}

#[turbo_tasks::value]
struct SideEffectsInPackageJsonIssue {
    source: IssueSource,
    description: Option<StyledString>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for SideEffectsInPackageJsonIssue {
    fn stage(&self) -> IssueStage {
        IssueStage::Parse
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Warning
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        self.source.file_path().await
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Invalid value for sideEffects in package.json"
        )))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(self.description.clone())
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }
}

#[turbo_tasks::value(shared)]
#[derive(Copy, Clone)]
pub enum SideEffectsDeclaration {
    SideEffectFree,
    SideEffectful,
    None,
}

#[turbo_tasks::function]
pub async fn get_side_effect_free_declaration(
    path: FileSystemPath,
    side_effect_free_packages: Option<Vc<Glob>>,
) -> Result<Vc<SideEffectsDeclaration>> {
    let find_package_json = find_context_file(path.parent(), package_json(), false).await?;
    // Always respect the package.json over the global side_effect_free_packages by checking it
    // first See #96333
    if let FindContextFileResult::Found(package_json, _) = &*find_package_json {
        match *side_effects_from_package_json(package_json.clone()).await? {
            SideEffectsValue::None => {}
            SideEffectsValue::Constant(side_effects) => {
                return Ok(if side_effects {
                    SideEffectsDeclaration::SideEffectful
                } else {
                    SideEffectsDeclaration::SideEffectFree
                }
                .cell());
            }
            SideEffectsValue::Glob(glob) => {
                if let Some(rel_path) = package_json.parent().get_relative_path_to(&path) {
                    let rel_path = rel_path.strip_prefix("./").unwrap_or(&rel_path);
                    return Ok(if glob.await?.matches(rel_path) {
                        SideEffectsDeclaration::SideEffectful
                    } else {
                        SideEffectsDeclaration::SideEffectFree
                    }
                    .cell());
                }
            }
        }
    }

    if let Some(side_effect_free_packages) = side_effect_free_packages
        && side_effect_free_packages.await?.matches(&path.path)
    {
        return Ok(SideEffectsDeclaration::SideEffectFree.cell());
    }

    Ok(SideEffectsDeclaration::None.cell())
}

#[turbo_tasks::value(shared)]
pub enum EcmascriptExports {
    /// A module using ESM exports.
    EsmExports(ResolvedVc<EsmExports>),
    /// A module using `__turbopack_export_namespace__`, used by custom module types.
    DynamicNamespace,
    /// A module using CommonJS exports.
    ///
    /// Carries the static export names when statically analyzable, for scope hoisting.
    /// `None` means that the exports were not analyzable by us.
    CommonJs(Option<CjsStaticExports>),
    /// No exports at all, and falling back to CommonJS semantics.
    EmptyCommonJs,
    /// A value that is made available as both the CommonJS `exports` and the ESM default export.
    Value,
    /// Some error occurred while determining exports.
    Unknown,
    /// No exports, used by custom module types.
    None,
}

#[turbo_tasks::value_impl]
impl EcmascriptExports {
    /// A view of these exports for a module that *borrows* them from another module, i.e. whose
    /// `get_exports` hands out the exports value of some other module verbatim.
    ///
    /// Export mangling is decided per module: the producing side keys on the module whose code
    /// generation emits the export object, and the consuming side on the module it imports from.
    /// An exports value shared by two module identities would let those two sides compute
    /// different keys for the same export, so a borrowed view is always unmangled — which both
    /// sides agree on.
    #[turbo_tasks::function]
    pub async fn borrowed(self: Vc<Self>) -> Result<Vc<EcmascriptExports>> {
        let this = self.await?;
        Ok(match &*this {
            EcmascriptExports::EsmExports(exports) => {
                let exports = exports.await?;
                if !exports.mangle_export_names {
                    return Ok(self);
                }
                EcmascriptExports::EsmExports(
                    EsmExports {
                        exports: exports.exports.clone(),
                        star_exports: exports.star_exports.clone(),
                        mangle_export_names: false,
                    }
                    .resolved_cell(),
                )
                .cell()
            }
            // Nothing else carries a mangling decision.
            _ => self,
        })
    }

    /// Returns whether this module should be split into separate locals and facade modules.
    ///
    /// Splitting is enabled for modules with re-exports (star exports or imported bindings),
    /// allowing tree shaking to separate local definitions from re-exports. It can also be opted
    /// into for export-name mangling, placing original names on a facade and shortened keys on
    /// locals. This is off by default because splitting a module into multiple parts can interfere
    /// with code that patches modules: patching the facade does not also patch the locals module.
    /// TODO: Make the mangling-only split compatible with module patching before enabling it by
    /// default (#99279).
    #[turbo_tasks::function]
    pub async fn split_locals_and_reexports(
        &self,
        mangle_via_materialized_namespace_object: bool,
    ) -> Result<Vc<bool>> {
        Ok(match self {
            EcmascriptExports::EsmExports(exports) => {
                let exports = exports.await?;
                let has_reexports = !exports.star_exports.is_empty()
                    || exports.exports.iter().any(|(_, export)| {
                        matches!(
                            export,
                            EsmExport::ImportedBinding(..) | EsmExport::ImportedNamespace(_)
                        )
                    });
                Vc::cell(
                    has_reexports
                        || (mangle_via_materialized_namespace_object
                            && exports.mangle_export_names
                            && !exports.exports.is_empty()),
                )
            }
            _ => Vc::cell(false),
        })
    }
}

/// A statically-analyzable CommonJS module's named exports, for scope hoisting.
/// See the analyzer's `CjsExportsCollector`.
#[derive(Clone, Debug, Hash)]
#[turbo_tasks::value(shared)]
pub struct CjsStaticExports {
    /// Recognized `exports.NAME` / `module.exports.NAME` names, in source order.
    pub export_names: Vec<RcStr>,
    /// Whether `exports.__esModule = true` is set.
    pub has_es_module: bool,
}

/// What calls of a CommonJS module's exports can rely on about `this`, from the module's own
/// analysis. See [`EcmascriptChunkPlaceable::cjs_export_this_info`].
///
/// This only describes the module's own writes. Any holder of the exports object can replace an
/// export at runtime, e.g. a test mock, which this can't see.
#[derive(Clone, Debug, Hash)]
#[turbo_tasks::value(shared)]
pub enum CjsExportThisInfo {
    /// The export names, sorted, for which every live recognized write assigns a function that
    /// provably never observes `this`. Only for a module whose writes all are recognized, see
    /// [`CjsStaticExports`].
    ThisFree(Vec<RcStr>),
    /// The module sets `module.exports` to exactly the exports of the module this `require`
    /// reference resolves to, and does nothing else.
    Forward(ResolvedVc<Box<dyn ModuleReference>>),
}

#[turbo_tasks::value(transparent)]
pub struct OptionCjsExportThisInfo(Option<CjsExportThisInfo>);
