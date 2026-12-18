use anyhow::{Context, Result};
use bincode::{Decode, Encode};
use rustc_hash::FxHashMap;
use smallvec::{SmallVec, smallvec};
use turbo_rcstr::RcStr;
use turbo_tasks::{
    NonLocalValue, ReadRef, ResolvedVc, TryJoinIterExt, ValueToString, Vc, debug::ValueDebugFormat,
};
use turbo_tasks_fs::SkippableRope;
use turbopack_core::{
    chunk::{ChunkItem, ChunkItemExt, ModuleId},
    code_builder::CodeCells,
};

use crate::{
    chunk::{
        EcmascriptChunkItemBatchGroup, EcmascriptChunkItemContent, EcmascriptChunkItemExt,
        EcmascriptChunkItemOrBatchWithAsyncInfo, EcmascriptChunkItemWithAsyncInfo,
        item::{ChunkItemFactoryContent, chunk_item_factory_content},
    },
    emit_options::ChunkItemMinifyOptions,
    minify::minify_chunk_item,
};

/// The module factory of a chunk item, minified on its own, stored as its own persisted cells so
/// that chunks can reference the minified bytes instead of persisting a copy (and so that a cache
/// restore doesn't re-minify unchanged factories).
///
/// Keyed by the content cell rather than by the chunk item, so that chunk size estimation (which
/// reads the estimated content) and code generation (which reads the final content) share one
/// minification: for most modules both are the same cell, see `chunk_item_factory_content`.
/// Modules whose estimated content differs (e.g. async loaders) produce two small factories. The
/// unminified factory is an intermediate of this task and isn't stored.
///
/// `minify_options` are the chunk item minify options of the chunking context's emit options (see
/// [`chunk_item_minify_options`](crate::chunk::chunk_item_minify_options)), used as given.
/// Without them the factory is returned as is.
#[turbo_tasks::function]
pub async fn minified_module_factory(
    content: Vc<EcmascriptChunkItemContent>,
    source_maps: bool,
    minify_options: Vc<ChunkItemMinifyOptions>,
) -> Result<Vc<CodeCells>> {
    let factory = content.await?.module_factory().await?;
    Ok(*match &minify_options.await?.options {
        Some(swc_minify_options) => minify_chunk_item(&factory, source_maps, swc_minify_options)?,
        None => factory,
    }
    .resolved_code_cells())
}

async fn code_module_id_and_path(
    item: &EcmascriptChunkItemWithAsyncInfo,
    minify: Option<ResolvedVc<ChunkItemMinifyOptions>>,
    source_maps: bool,
) -> Result<CodeModuleIdAndPath> {
    let async_info = item.async_info.map(|info| *info);
    let path = item.chunk_item.asset_ident().to_string().owned().await?;
    // `None` here means chunk items aren't minified. A strict factory keeps its `"use strict"`
    // directive either way; the chunk drops it where it places the factory in a strict context
    // (see `write_module_factories`).
    let (cells, strict) = if let Ok(ChunkItemFactoryContent::Minified { factory, strict }) =
        chunk_item_factory_content(
            item.chunk_item,
            async_info,
            false,
            minify.map(|options| *options),
            source_maps,
        )
        .await
    {
        (
            factory
                .to_resolved()
                .await
                .with_context(|| format!("failed to minify the module factory of {path}"))?,
            strict,
        )
    } else {
        // Not minified per item, or the content failed to generate. Dropping that error is
        // intentional: `code` reports it as an issue and returns a factory that throws it, so the
        // chunk still builds.
        let factory = item.chunk_item.code(async_info).await?;
        (factory.code, factory.strict)
    };
    let cells_value = cells.await?;
    Ok(CodeModuleIdAndPath {
        id: item.chunk_item.id().await?,
        code: cells_value.code(),
        cells,
        path,
        strict,
    })
}

/// A chunk item's module factory, as referenced by a chunk. Holds only references to the
/// factory's cells, not its bytes, so it stays equal when only the factory's bytes change (and a
/// chunk's composition, which depends on it, isn't recomputed). Being references, ids and paths
/// only, it is cheap to persist.
#[derive(Clone, PartialEq, Eq, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub struct CodeModuleIdAndPath {
    pub id: ModuleId,
    /// The factory's persisted cells.
    pub cells: ResolvedVc<CodeCells>,
    /// The cell holding the factory's bytes, with its strict directive (if any) as the skip
    /// range ([`CodeCells::code`]).
    pub code: ResolvedVc<SkippableRope>,
    pub path: RcStr,
    pub strict: bool,
}

/// Persisted: it only holds references, ids and paths (see [`CodeModuleIdAndPath`]).
#[turbo_tasks::value(transparent)]
pub struct CodeModuleIdsAndPaths(
    #[bincode(with = "turbo_bincode::smallvec")] SmallVec<[CodeModuleIdAndPath; 1]>,
);

/// Persisted: the values only hold references, ids and paths (see [`CodeModuleIdAndPath`]).
#[turbo_tasks::value(transparent)]
pub struct BatchGroupCodeModuleIdsAndPaths(
    FxHashMap<EcmascriptChunkItemOrBatchWithAsyncInfo, ReadRef<CodeModuleIdsAndPaths>>,
);

#[turbo_tasks::function]
pub async fn batch_group_code_module_ids_and_paths(
    batch_group: Vc<EcmascriptChunkItemBatchGroup>,
    minify: Option<ResolvedVc<ChunkItemMinifyOptions>>,
    source_maps: bool,
) -> Result<Vc<BatchGroupCodeModuleIdsAndPaths>> {
    Ok(Vc::cell(
        batch_group
            .await?
            .items
            .iter()
            .map(async |item| {
                Ok((
                    item.clone(),
                    item_code_module_ids_and_paths(
                        item.clone(),
                        minify.map(|options| *options),
                        source_maps,
                    )
                    .await?,
                ))
            })
            .try_join()
            .await?
            .into_iter()
            .collect(),
    ))
}

#[turbo_tasks::function]
pub async fn item_code_module_ids_and_paths(
    item: EcmascriptChunkItemOrBatchWithAsyncInfo,
    minify: Option<ResolvedVc<ChunkItemMinifyOptions>>,
    source_maps: bool,
) -> Result<Vc<CodeModuleIdsAndPaths>> {
    Ok(Vc::cell(match item {
        EcmascriptChunkItemOrBatchWithAsyncInfo::ChunkItem(item) => {
            smallvec![code_module_id_and_path(&item, minify, source_maps).await?]
        }
        EcmascriptChunkItemOrBatchWithAsyncInfo::Batch(batch) => batch
            .await?
            .chunk_items
            .iter()
            .map(async |item| code_module_id_and_path(item, minify, source_maps).await)
            .try_join()
            .await?
            .into(),
    }))
}
