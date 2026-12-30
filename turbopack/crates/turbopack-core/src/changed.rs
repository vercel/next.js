use anyhow::Result;
use turbo_tasks::{
    Completion, Completions, FixintU64, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt, Vc,
    graph::{AdjacencyMap, GraphTraversal},
};
use turbo_tasks_hash::{HashAlgorithm, hash_xxh3_hash64};

use crate::{
    asset::{Asset, no_hash_salt},
    module::Module,
    reference::referenced_modules_and_affecting_sources,
    source::Source,
};

async fn get_referenced_modules_and_affecting_sources(
    parent: ResolvedVc<Box<dyn Module>>,
) -> Result<impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + Send> {
    // This graph is only used for change detection. Traverse resolved modules and affecting
    // sources without emitting module-type issues for unrelated files matched by dynamic requests.
    let modules = referenced_modules_and_affecting_sources(*parent, false)
        .await?
        .iter()
        .flat_map(|(_, resolved)| resolved.modules.iter().copied())
        .collect::<Vec<_>>();
    Ok(modules.into_iter())
}

/// Returns a completion that changes when any content of any asset in the whole
/// asset graph changes.
/// Also changes when the resolution of any referenced module changes (= affecting sources).
#[turbo_tasks::function]
pub async fn any_source_content_changed_of_module(
    root: ResolvedVc<Box<dyn Module>>,
) -> Result<Vc<Completion>> {
    let completions = AdjacencyMap::new()
        .visit([root], get_referenced_modules_and_affecting_sources)
        .await
        .completed()?
        .into_postorder_topological()
        .map(|m| source_changed(*m))
        .map(|v| v.to_resolved())
        .try_join()
        .await?;

    Ok(Vc::<Completions>::cell(completions).completed())
}

/// A stable version of the source file paths and contents in a module graph.
#[turbo_tasks::function]
pub async fn source_graph_version(root: ResolvedVc<Box<dyn Module>>) -> Result<Vc<FixintU64>> {
    let mut sources = AdjacencyMap::new()
        .visit([root], get_referenced_modules_and_affecting_sources)
        .await
        .completed()?
        .into_postorder_topological()
        .map(async |module| {
            let Some(source) = *module.source().await? else {
                return Ok(None);
            };
            let path = source.ident().await?.path.path.clone();
            let hash = source
                .content()
                .content_hash(no_hash_salt(), HashAlgorithm::default())
                .owned()
                .await?;
            anyhow::Ok(Some((path, hash)))
        })
        .try_flat_join()
        .await?;
    sources.sort_unstable();
    sources.dedup();
    Ok(Vc::cell(hash_xxh3_hash64(sources)))
}

/// Returns a completion that changes when the content of the given asset
/// changes.
#[turbo_tasks::function]
pub async fn content_changed(asset: Vc<Box<dyn Asset>>) -> Result<Vc<Completion>> {
    // Reading the file content is enough to add as dependency
    asset.content().file_content().await?;
    Ok(Completion::new())
}

/// Returns a completion that changes when the content of the given asset
/// changes.
#[turbo_tasks::function]
pub async fn source_changed(asset: Vc<Box<dyn Module>>) -> Result<Vc<Completion>> {
    if let Some(source) = *asset.source().await? {
        // Reading the file content is enough to add as dependency
        source.content().file_content().await?;
    }
    Ok(Completion::new())
}
