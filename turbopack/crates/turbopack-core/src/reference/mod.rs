use std::collections::HashSet;

use anyhow::Result;
use bincode::{Decode, Encode};
use smallvec::SmallVec;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    FxIndexSet, NonLocalValue, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt, ValueToString, Vc,
    debug::ValueDebugFormat,
};

use crate::{
    chunk::{ChunkingType, TracedMode},
    issue::IssueSource,
    module::{ActivatableModule, Module, Modules},
    output::{
        ExpandOutputAssetsInput, ExpandedOutputAssets, OutputAsset, OutputAssets,
        expand_output_assets,
    },
    raw_module::RawModule,
    resolve::{BindingUsage, ExportUsage, ImportUsage, ModuleResolveResult},
};
pub mod source_map;

pub use source_map::SourceMapReference;

/// A reference to one or multiple [Module]s, [OutputAsset]s or other special
/// things.
///
/// [Module]: crate::module::Module
/// [OutputAsset]: crate::output::OutputAsset
#[turbo_tasks::value_trait]
pub trait ModuleReference: ValueToString {
    #[turbo_tasks::plain_function]
    fn resolve_reference(self: Vc<Self>) -> Vc<ModuleResolveResult>;
    // TODO think about different types
    // fn kind(&self) -> Vc<AssetReferenceType>;

    fn chunking_type(&self) -> Option<ChunkingType>;

    fn binding_usage(&self) -> BindingUsage {
        BindingUsage::default()
    }

    fn source(&self) -> Option<IssueSource> {
        None
    }
}

/// A [`ModuleReference`] created by tracing a dynamic filesystem access (e.g.
/// `fs.readFileSync`, `path.join`) for the purpose of Node File Tracing.
#[turbo_tasks::value_trait]
pub trait DynamicTraceReference: ModuleReference {
    /// The name of the function/call that created this reference (e.g.
    /// `fs.readFileSync`). Used to name the offending call in tracing
    /// diagnostics so the suggested fix refers to the actual call rather than an
    /// example.
    fn origin_fn_name(&self) -> RcStr;
}

/// Multiple [ModuleReference]s
#[turbo_tasks::value(transparent)]
pub struct ModuleReferences(Vec<ResolvedVc<Box<dyn ModuleReference>>>);

#[turbo_tasks::value_impl]
impl ModuleReferences {
    /// An empty list of [ModuleReference]s
    #[turbo_tasks::function]
    pub fn empty() -> Vc<Self> {
        Vc::cell(Vec::new())
    }
}

#[turbo_tasks::value]
#[derive(ValueToString)]
#[value_to_string(self.description)]
pub struct SingleChunkableModuleReference {
    asset: ResolvedVc<Box<dyn Module>>,
    description: RcStr,
    export: ExportUsage,
}

#[turbo_tasks::value_impl]
impl SingleChunkableModuleReference {
    #[turbo_tasks::function]
    pub async fn new(
        asset: ResolvedVc<Box<dyn Module>>,
        description: RcStr,
        export: Vc<ExportUsage>,
    ) -> Result<Vc<Self>> {
        Ok(Self::cell(SingleChunkableModuleReference {
            asset,
            description,
            export: export.owned().await?,
        }))
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for SingleChunkableModuleReference {
    #[turbo_tasks::plain_function]
    fn resolve_reference(&self) -> Vc<ModuleResolveResult> {
        *ModuleResolveResult::module(self.asset)
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Parallel {
            inherit_async: true,
            hoisted: false,
        })
    }

    fn binding_usage(&self) -> BindingUsage {
        BindingUsage {
            import: ImportUsage::TopLevel,
            export: self.export.clone(),
            required: false,
            module_exports_default: false,
        }
    }
}

/// Aggregates all [Module]s referenced by an [Module]. [ModuleReference]
/// This does not include transitively references [Module]s, but it includes
/// primary and secondary [Module]s referenced.
///
/// [Module]: crate::module::Module
#[turbo_tasks::function]
pub async fn referenced_modules_and_affecting_sources(
    module: Vc<Box<dyn Module>>,
    include_binding_usage: bool,
) -> Result<Vc<ModulesWithRefData>> {
    let modules = module
        .references()
        .await?
        .iter()
        .map(async |reference| {
            let trait_ref = reference.into_trait_ref().await?;
            let resolve_result = reference.resolve_reference().await?.await?;
            if let Some(chunking_type) = &trait_ref.chunking_type() {
                let mut modules: SmallVec<[_; 2]> =
                    resolve_result.primary_modules_raw_iter().collect();
                modules.extend(
                    resolve_result
                        .affecting_sources_iter()
                        .map(async |source| {
                            Ok(ResolvedVc::upcast(
                                RawModule::new(*source).to_resolved().await?,
                            ))
                        })
                        .try_join()
                        .await?,
                );

                let binding_usage = if include_binding_usage {
                    trait_ref.binding_usage()
                } else {
                    BindingUsage::default()
                };

                return Ok(Some((
                    *reference,
                    ResolvedReference {
                        chunking_type: chunking_type.clone(),
                        binding_usage,
                        modules,
                    },
                )));
            }
            Ok(None)
        })
        .try_flat_join()
        .await?;
    Ok(Vc::cell(modules))
}

#[turbo_tasks::value]
#[derive(ValueToString)]
#[value_to_string("traced {}", self.module.ident())]
pub struct TracedModuleReference {
    module: ResolvedVc<Box<dyn Module>>,
    mode: TracedMode,
}

#[turbo_tasks::value_impl]
impl ModuleReference for TracedModuleReference {
    #[turbo_tasks::plain_function]
    fn resolve_reference(&self) -> Vc<ModuleResolveResult> {
        *ModuleResolveResult::module(self.module)
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced { mode: self.mode })
    }
}

#[turbo_tasks::value_impl]
impl TracedModuleReference {
    #[turbo_tasks::function]
    pub fn new(module: ResolvedVc<Box<dyn Module>>, mode: TracedMode) -> Vc<Self> {
        Self::cell(TracedModuleReference { module, mode })
    }
}

/// Aggregates all primary [`Module`]s referenced by an [`Module`]. This does not include
/// transitively references [`Module`]s, only includes primary [`Module`]s referenced.
///
/// [`Module`]: crate::module::Module
#[turbo_tasks::function]
pub async fn primary_referenced_modules(module: Vc<Box<dyn Module>>) -> Result<Vc<Modules>> {
    let mut set = HashSet::new();
    let modules = module
        .references()
        .await?
        .iter()
        .map(async |reference| {
            reference
                .resolve_reference()
                .await?
                .await?
                .primary_modules()
                .await
        })
        .try_join()
        .await?
        .into_iter()
        .flatten()
        .filter(|&module| set.insert(module))
        .collect();
    Ok(Vc::cell(modules))
}

#[derive(Clone, Eq, PartialEq, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub struct ResolvedReference {
    pub chunking_type: ChunkingType,
    pub binding_usage: BindingUsage,
    pub modules: SmallVec<[ResolvedVc<Box<dyn Module>>; 2]>,
}

#[turbo_tasks::value(transparent)]
pub struct ModulesWithRefData(Vec<(ResolvedVc<Box<dyn ModuleReference>>, ResolvedReference)>);

/// Aggregates all primary [Module]s referenced by an [Module] via [ModuleReference]s with a
/// non-empty chunking_type. This does not include transitively referenced [Module]s, only primary
/// [Module]s referenced.
///
/// With `activated`, an [ActivatableModule] contributes its activated references instead.
///
/// [Module]: crate::module::Module
/// [ActivatableModule]: crate::module::ActivatableModule
#[turbo_tasks::function]
pub async fn primary_chunkable_referenced_modules(
    module: ResolvedVc<Box<dyn Module>>,
    include_traced: bool,
    include_binding_usage: bool,
    activated: bool,
) -> Result<Vc<ModulesWithRefData>> {
    let references = if activated
        && let Some(module) = ResolvedVc::try_sidecast::<Box<dyn ActivatableModule>>(module)
    {
        module.activated_references()
    } else {
        module.references()
    };
    let modules = references
        .await?
        .iter()
        .map(async |reference| {
            let trait_ref = reference.into_trait_ref().await?;
            if let Some(chunking_type) = &trait_ref.chunking_type() {
                if !include_traced && chunking_type.is_traced() {
                    return Ok(None);
                }

                let resolved = reference
                    .resolve_reference()
                    .await?
                    .await?
                    .primary_modules()
                    .await?;
                let binding_usage = if include_binding_usage {
                    trait_ref.binding_usage()
                } else {
                    BindingUsage::default()
                };

                return Ok(Some((
                    *reference,
                    ResolvedReference {
                        chunking_type: chunking_type.clone(),
                        binding_usage,
                        modules: resolved,
                    },
                )));
            }
            Ok(None)
        })
        .try_flat_join()
        .await?;
    Ok(Vc::cell(modules))
}

/// Walks the asset graph from multiple assets and collect all referenced
/// assets.
#[turbo_tasks::function]
pub async fn all_assets_from_entries(
    entries: Vc<OutputAssets>,
) -> Result<Vc<ExpandedOutputAssets>> {
    Ok(Vc::cell(
        expand_output_assets(
            entries
                .await?
                .into_iter()
                .map(ExpandOutputAssetsInput::Asset),
            true,
        )
        .await?,
    ))
}

/// Walks the asset graph from multiple assets and collect all referenced
/// assets.
#[turbo_tasks::function]
pub async fn all_assets_from_entry(
    entry: ResolvedVc<Box<dyn OutputAsset>>,
) -> Result<Vc<ExpandedOutputAssets>> {
    Ok(Vc::cell(
        expand_output_assets(std::iter::once(ExpandOutputAssetsInput::Asset(entry)), true).await?,
    ))
}

/// Collects the same assets in the same order as [`all_assets_from_entries`], but reuses the
/// shared per-entry expansion ([`all_assets_from_entry`]) of each entry instead of walking the
/// whole graph again.
///
/// Use this when many callers expand overlapping lists of entries, e.g. one per route. Each entry
/// is then expanded once and its result is shared by all callers. The caller only depends on the
/// expansion results of its entries, not on every visited node.
///
/// The result is identical to [`all_assets_from_entries`]: the expansion is a depth-first
/// postorder that visits the entries in order. Once an entry has been visited, every node reachable
/// from it has been visited too, so the joint postorder is the concatenation of the per-entry
/// postorders, where nodes already seen are skipped.
pub async fn all_assets_from_each_entry(
    entries: impl IntoIterator<Item = ResolvedVc<Box<dyn OutputAsset>>>,
) -> Result<Vec<ResolvedVc<Box<dyn OutputAsset>>>> {
    let expanded = entries
        .into_iter()
        .map(|entry| all_assets_from_entry(*entry))
        .try_join()
        .await?;
    let mut assets = FxIndexSet::default();
    for entry_assets in &expanded {
        assets.extend(entry_assets.iter().copied());
    }
    Ok(assets.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use anyhow::Result;
    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::{Completion, ResolvedVc, Vc};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{FileSystem, FileSystemPath, VirtualFileSystem};

    use crate::{
        asset::{Asset, AssetContent},
        output::{
            OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsReferences,
            OutputAssetsWithReferenced,
        },
        reference::{all_assets_from_each_entry, all_assets_from_entries},
    };

    /// `(name, child assets, child references)`. Names starting with `R` are references
    /// (`OutputAssetsReference`s that are no `OutputAsset`s), all others are assets. The graph
    /// has shared subgraphs, reference-only nodes, and cycles (`R1` <-> `R2`, `a` -> `R1` -> `x`
    /// -> `a`).
    const GRAPH: &[(&str, &[&str], &[&str])] = &[
        ("a", &["s", "m1"], &["R1"]),
        ("b", &["s", "m2"], &["R1"]),
        ("s", &["smap"], &["R2"]),
        ("x", &["a"], &[]),
        ("m1", &[], &[]),
        ("m2", &[], &[]),
        ("smap", &[], &[]),
        ("y", &[], &[]),
        ("R1", &["s", "x"], &["R2"]),
        ("R2", &["y"], &["R1"]),
    ];

    async fn children(name: &str) -> Result<OutputAssetsWithReferenced> {
        let (_, assets, references) = GRAPH
            .iter()
            .find(|(n, ..)| *n == name)
            .expect("unknown test node");
        let mut asset_vcs = Vec::new();
        for asset in *assets {
            asset_vcs.push(test_asset(RcStr::from(*asset)).to_resolved().await?);
        }
        let mut reference_vcs = Vec::new();
        for reference in *references {
            reference_vcs.push(
                test_reference(RcStr::from(*reference))
                    .to_resolved()
                    .await?,
            );
        }
        Ok(OutputAssetsWithReferenced {
            assets: ResolvedVc::cell(asset_vcs),
            referenced_assets: OutputAssets::empty_resolved(),
            references: ResolvedVc::<OutputAssetsReferences>::cell(reference_vcs),
        })
    }

    #[turbo_tasks::value]
    struct TestAsset {
        name: RcStr,
    }

    #[turbo_tasks::function]
    fn test_asset(name: RcStr) -> Vc<Box<dyn OutputAsset>> {
        Vc::upcast(TestAsset { name }.cell())
    }

    #[turbo_tasks::value_impl]
    impl OutputAssetsReference for TestAsset {
        #[turbo_tasks::function]
        async fn references(&self) -> Result<Vc<OutputAssetsWithReferenced>> {
            Ok(children(&self.name).await?.cell())
        }
    }

    #[turbo_tasks::value_impl]
    impl OutputAsset for TestAsset {
        #[turbo_tasks::function]
        async fn path(&self) -> Result<Vc<FileSystemPath>> {
            let root = VirtualFileSystem::new_with_name(rcstr!("expand-test"))
                .root()
                .await?;
            Ok(root.join(&self.name)?.cell())
        }
    }

    #[turbo_tasks::value_impl]
    impl Asset for TestAsset {
        #[turbo_tasks::function]
        fn content(&self) -> Vc<AssetContent> {
            panic!("TestAsset::content shouldn't be called")
        }
    }

    #[turbo_tasks::value]
    struct TestReference {
        name: RcStr,
    }

    #[turbo_tasks::function]
    fn test_reference(name: RcStr) -> Vc<Box<dyn OutputAssetsReference>> {
        Vc::upcast(TestReference { name }.cell())
    }

    #[turbo_tasks::value_impl]
    impl OutputAssetsReference for TestReference {
        #[turbo_tasks::function]
        async fn references(&self) -> Result<Vc<OutputAssetsWithReferenced>> {
            Ok(children(&self.name).await?.cell())
        }
    }

    async fn names(assets: &[ResolvedVc<Box<dyn OutputAsset>>]) -> Result<Vec<RcStr>> {
        let mut names = Vec::new();
        for asset in assets {
            names.push(
                ResolvedVc::try_downcast_type::<TestAsset>(*asset)
                    .expect("only test assets")
                    .await?
                    .name
                    .clone(),
            );
        }
        Ok(names)
    }

    #[turbo_tasks::function(operation, root)]
    async fn each_entry_matches_joint_expansion_operation() -> Result<Vc<Completion>> {
        let entry_lists: &[&[&str]] = &[
            &["a", "b"],
            &["b", "a"],
            &["a", "a", "b"],
            &["s", "b", "a"],
            &["x", "b"],
            &["m2", "smap", "b"],
            &[],
        ];
        for entries in entry_lists {
            let mut entry_vcs = Vec::new();
            for entry in *entries {
                entry_vcs.push(test_asset(RcStr::from(*entry)).to_resolved().await?);
            }
            let joint = all_assets_from_entries(Vc::cell(entry_vcs.clone())).await?;
            let each = all_assets_from_each_entry(entry_vcs).await?;
            if *entries == ["a", "b"] {
                // Postorder, following assets before references, skipping reference nodes.
                assert_eq!(
                    names(&joint).await?,
                    ["smap", "y", "x", "s", "m1", "a", "m2", "b"]
                );
            }
            assert_eq!(
                names(&each).await?,
                names(&joint).await?,
                "entries {entries:?}"
            );
        }
        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn each_entry_matches_joint_expansion() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            each_entry_matches_joint_expansion_operation()
                .read_strongly_consistent()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
    }
}
