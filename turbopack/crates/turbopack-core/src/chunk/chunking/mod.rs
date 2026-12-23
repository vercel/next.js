use std::future::IntoFuture;

use anyhow::{Result, bail};
use bincode::{Decode, Encode};
use rustc_hash::FxHashMap;
use smallvec::{SmallVec, smallvec};
use tracing::{Instrument, Level};
use turbo_rcstr::RcStr;
use turbo_tasks::{
    FxIndexMap, FxIndexSet, NonLocalValue, ReadRef, ResolvedVc, TryJoinIterExt, ValueToString, Vc,
    debug::ValueDebugFormat,
};

use crate::{
    chunk::{
        Chunk, ChunkItem, ChunkItemWithAsyncModuleInfo, ChunkType, ChunkingContext, Chunks,
        batch_info,
        chunk_item_batch::{
            ChunkItemBatchGroup, ChunkItemBatchGroups, ChunkItemBatchWithAsyncModuleInfo,
            ChunkItemOrBatchWithAsyncModuleInfo, ChunkItemOrBatchWithAsyncModuleInfos,
        },
        chunking::{
            dev::{app_vendors_split, expand_batches},
            production::{CandidateMode, make_production_chunks},
            style_production::make_style_production_chunks,
        },
    },
    module_graph::ModuleGraph,
};

mod deterministic_grouping;
mod dev;
mod production;
mod style_production;

pub use production::DEFAULT_ESTIMATED_REQUEST_COST_BYTES;

#[turbo_tasks::value]
struct ChunkItemsWithInfo {
    #[allow(clippy::type_complexity)]
    by_type: SmallVec<
        [(
            ResolvedVc<Box<dyn ChunkType>>,
            SmallVec<[ChunkItemOrBatchWithInfo; 1]>,
            SmallVec<[ResolvedVc<ChunkItemBatchGroup>; 1]>,
        ); 1],
    >,
}

#[turbo_tasks::value(transparent)]
struct BatchChunkItemsWithInfo(
    FxHashMap<ChunkItemOrBatchWithAsyncModuleInfo, ResolvedVc<ChunkItemsWithInfo>>,
);

#[derive(Clone, PartialEq, Eq, NonLocalValue, ValueDebugFormat, Encode, Decode)]
enum ChunkItemOrBatchWithInfo {
    ChunkItem {
        chunk_item: ChunkItemWithAsyncModuleInfo,
        size: usize,
        asset_ident: RcStr,
    },
    Batch {
        batch: ResolvedVc<ChunkItemBatchWithAsyncModuleInfo>,
        size: usize,
    },
}

impl ChunkItemOrBatchWithInfo {
    fn size(&self) -> usize {
        match self {
            ChunkItemOrBatchWithInfo::ChunkItem { size, .. } => *size,
            ChunkItemOrBatchWithInfo::Batch { size, .. } => *size,
        }
    }
}

#[turbo_tasks::function]
async fn batch_size(
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    ty: ResolvedVc<Box<dyn ChunkType>>,
    batch: Vc<ChunkItemBatchWithAsyncModuleInfo>,
) -> Result<Vc<usize>> {
    let size = batch
        .await?
        .chunk_items
        .iter()
        .map(
            |&ChunkItemWithAsyncModuleInfo {
                 chunk_item,
                 chunk_type: _,
                 async_info,
                 module: _,
             }| {
                ty.chunk_item_size(chunking_context, *chunk_item, async_info.map(|info| *info))
            },
        )
        .try_join()
        .await?
        .into_iter()
        .map(|size| *size)
        .sum();
    Ok(Vc::cell(size))
}

async fn plain_chunk_items_with_info(
    chunk_item_or_batch: ChunkItemOrBatchWithAsyncModuleInfo,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<ChunkItemsWithInfo> {
    Ok(match chunk_item_or_batch {
        ChunkItemOrBatchWithAsyncModuleInfo::ChunkItem(chunk_item_with_info) => {
            let ChunkItemWithAsyncModuleInfo {
                chunk_item,
                chunk_type,
                async_info,
                module: _,
            } = chunk_item_with_info;

            let asset_ident = chunk_item.asset_ident().to_string();
            let chunk_item_size = chunk_type.chunk_item_size(
                chunking_context,
                *chunk_item,
                async_info.map(|info| *info),
            );

            ChunkItemsWithInfo {
                by_type: smallvec![(
                    chunk_type,
                    smallvec![ChunkItemOrBatchWithInfo::ChunkItem {
                        chunk_item: chunk_item_with_info,
                        size: *chunk_item_size.await?,
                        asset_ident: asset_ident.owned().await?,
                    }],
                    SmallVec::new(),
                )],
            }
        }
        ChunkItemOrBatchWithAsyncModuleInfo::Batch(batch) => {
            let batch_by_type = batch.split_by_chunk_type().await?;
            let by_type = batch_by_type
                .iter()
                .map(|&(ty, ref chunk_item_or_batch)| {
                    plain_chunk_items_with_info_with_type(
                        chunk_item_or_batch,
                        ty,
                        None,
                        chunking_context,
                    )
                })
                .try_join()
                .await?;
            ChunkItemsWithInfo {
                by_type: by_type.into_iter().collect(),
            }
        }
    })
}

async fn plain_chunk_items_with_info_with_type(
    chunk_item_or_batch: &ChunkItemOrBatchWithAsyncModuleInfo,
    ty: ResolvedVc<Box<dyn ChunkType>>,
    batch_group: Option<ResolvedVc<ChunkItemBatchGroup>>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<(
    ResolvedVc<Box<dyn ChunkType>>,
    SmallVec<[ChunkItemOrBatchWithInfo; 1]>,
    SmallVec<[ResolvedVc<ChunkItemBatchGroup>; 1]>,
)> {
    match chunk_item_or_batch {
        ChunkItemOrBatchWithAsyncModuleInfo::ChunkItem(chunk_item_with_info) => {
            let &ChunkItemWithAsyncModuleInfo {
                chunk_item,
                chunk_type: _,
                async_info,
                module: _,
            } = chunk_item_with_info;

            let asset_ident = chunk_item.asset_ident().to_string();
            let chunk_item_size =
                ty.chunk_item_size(chunking_context, *chunk_item, async_info.map(|info| *info));
            Ok((
                ty,
                smallvec![ChunkItemOrBatchWithInfo::ChunkItem {
                    chunk_item: *chunk_item_with_info,
                    size: *chunk_item_size.await?,
                    asset_ident: asset_ident.owned().await?,
                }],
                batch_group.into_iter().collect(),
            ))
        }
        &ChunkItemOrBatchWithAsyncModuleInfo::Batch(batch) => {
            let size = *batch_size(chunking_context, *ty, *batch).await?;
            Ok((
                ty,
                smallvec![ChunkItemOrBatchWithInfo::Batch { batch, size }],
                batch_group.into_iter().collect(),
            ))
        }
    }
}

#[turbo_tasks::function]
async fn chunk_items_with_info(
    chunk_item_or_batch: ChunkItemOrBatchWithAsyncModuleInfo,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<Vc<ChunkItemsWithInfo>> {
    let chunk_items_with_info =
        plain_chunk_items_with_info(chunk_item_or_batch, chunking_context).await?;
    Ok(chunk_items_with_info.cell())
}

#[turbo_tasks::function]
async fn chunk_items_with_info_with_type(
    chunk_item_or_batch: ChunkItemOrBatchWithAsyncModuleInfo,
    ty: ResolvedVc<Box<dyn ChunkType>>,
    batch_group: Option<ResolvedVc<ChunkItemBatchGroup>>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<Vc<ChunkItemsWithInfo>> {
    let result = plain_chunk_items_with_info_with_type(
        &chunk_item_or_batch,
        ty,
        batch_group,
        chunking_context,
    )
    .await?;
    Ok(ChunkItemsWithInfo {
        by_type: smallvec![result],
    }
    .cell())
}

#[turbo_tasks::function]
async fn batch_chunk_items_with_info(
    batch_group: Vc<ChunkItemBatchGroup>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<Vc<BatchChunkItemsWithInfo>> {
    let split_batch_group = batch_group.split_by_chunk_type().await?;
    if split_batch_group.len() == 1 {
        let (ty, batch) = split_batch_group.into_iter().next().unwrap();
        Ok(batch_chunk_items_with_info_with_type(
            *batch,
            *ty,
            chunking_context,
        ))
    } else {
        let maps = split_batch_group
            .into_iter()
            .map(|(ty, batch)| batch_chunk_items_with_info_with_type(*batch, *ty, chunking_context))
            .try_join()
            .await?;
        Ok(Vc::cell(
            maps.iter()
                .flatten()
                .map(|(key, &value)| (key.clone(), value))
                .collect(),
        ))
    }
}

#[turbo_tasks::function]
async fn batch_chunk_items_with_info_with_type(
    batch_group: Vc<ChunkItemBatchGroup>,
    ty: Vc<Box<dyn ChunkType>>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<Vc<BatchChunkItemsWithInfo>> {
    let map = batch_group
        .await?
        .items
        .iter()
        .map(async |item| {
            Ok((
                item.clone(),
                chunk_items_with_info_with_type(
                    item.clone(),
                    ty,
                    Some(batch_group),
                    chunking_context,
                )
                .to_resolved()
                .await?,
            ))
        })
        .try_join()
        .await?
        .into_iter()
        .collect();
    Ok(Vc::cell(map))
}

/// Creates chunks based on heuristics for the passed `chunk_items`.
#[turbo_tasks::function]
pub async fn make_chunks(
    module_graph: Vc<ModuleGraph>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    chunk_items_or_batches: ResolvedVc<ChunkItemOrBatchWithAsyncModuleInfos>,
    batch_groups: ResolvedVc<ChunkItemBatchGroups>,
    key_prefix: RcStr,
) -> Result<Vc<Chunks>> {
    let chunking_configs = &*chunking_context.chunking_configs().await?;
    let dev_chunking_configs = &*chunking_context.dev_chunking_configs().await?;
    let chunk_items_or_batches = chunk_items_or_batches.await?;
    let batch_groups = batch_groups.await?;

    let span = tracing::trace_span!(
        "get chunk item info",
        chunk_items_or_batches = chunk_items_or_batches.len(),
        batch_groups = batch_groups.len()
    );
    let chunk_items: Vec<ReadRef<ChunkItemsWithInfo>> = batch_info(
        &batch_groups,
        &chunk_items_or_batches,
        |batch_group| batch_chunk_items_with_info(batch_group, *chunking_context).into_future(),
        |c| chunk_items_with_info(c.clone(), *chunking_context).to_resolved(),
    )
    .instrument(span)
    .await?
    .into_iter()
    .try_join()
    .await?;

    let mut map = FxIndexMap::<_, (Vec<_>, FxIndexSet<_>)>::default();
    for result in chunk_items.iter() {
        for (ty, chunk_items, batch_groups) in result.by_type.iter() {
            let entry = map.entry(*ty).or_default();
            entry.0.extend(chunk_items);
            entry.1.extend(batch_groups);
        }
    }

    let mut chunks = Vec::new();
    for (ty, (chunk_items, batch_groups)) in map {
        let ty_name = ty.to_string().await?;
        let span = tracing::trace_span!("make chunks for type", name = display(&ty_name));
        async {
            let chunking_config = chunking_configs.get(&ty);
            let is_style = *ty.is_style().await?;
            // Commons chunking in development, see `ChunkingContext::dev_chunking_configs`.
            let dev_chunking_config = if chunking_config.is_none() && !is_style {
                dev_chunking_configs.get(&ty)
            } else {
                None
            };
            let mut split_context = SplitContext {
                ty,
                chunking_context,
                chunks: &mut chunks,
                min_component_chunk_size: chunking_config
                    .or(dev_chunking_config)
                    .filter(|config| config.generate_component_chunks)
                    .map(|config| config.min_component_chunk_size),
                // The order of style chunk items is semantic (CSS cascade), so keep it.
                canonical_order: !is_style,
            };

            if let Some(chunking_config) = chunking_config {
                // Production chunking
                if is_style {
                    make_style_production_chunks(
                        chunk_items,
                        batch_groups.into_iter().collect(),
                        module_graph,
                        chunking_context,
                        chunking_config,
                        split_context,
                    )
                    .await?;
                } else {
                    make_production_chunks(
                        chunk_items,
                        batch_groups.into_iter().collect(),
                        module_graph,
                        chunking_config,
                        CandidateMode::Production,
                        split_context,
                    )
                    .await?;
                }
            } else if let Some(dev_chunking_config) = dev_chunking_config {
                // Development chunking with commons chunking
                let chunk_items = expand_batches(chunk_items, ty, chunking_context).await?;
                let chunk_items = chunk_items.iter().collect();
                make_production_chunks(
                    chunk_items,
                    Vec::new(),
                    module_graph,
                    dev_chunking_config,
                    CandidateMode::DevCommons,
                    split_context,
                )
                .await?;
            } else {
                // Development chunking
                if is_style {
                    make_chunk(
                        chunk_items,
                        Vec::new(),
                        Vec::new(),
                        &mut format!("{key_prefix}{ty_name}"),
                        &mut split_context,
                    )
                    .await?;
                } else {
                    let chunk_items = expand_batches(chunk_items, ty, chunking_context).await?;
                    let chunk_items = chunk_items.iter().collect();
                    app_vendors_split(
                        chunk_items,
                        format!("{key_prefix}{ty_name}"),
                        &mut split_context,
                    )
                    .await?;
                }
            }

            anyhow::Ok(())
        }
        .instrument(span)
        .await?
    }

    // Resolve all chunks before returning
    let resolved_chunks = chunks
        .into_iter()
        .map(|chunk| chunk.to_resolved())
        .try_join()
        .await?;

    Ok(Vc::cell(resolved_chunks))
}

struct SplitContext<'a> {
    ty: ResolvedVc<Box<dyn ChunkType>>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    // resolution of `chunks` is deferred so it can be done with `try_join` at the end, letting as
    // much work happen in parallel as possible.
    chunks: &'a mut Vec<Vc<Box<dyn Chunk>>>,
    /// When set, merged chunks also emit their constituent component chunks (see
    /// [`make_chunk`]), with this minimum size for a component chunk to be emitted on its own.
    min_component_chunk_size: Option<usize>,
    /// Whether chunk items (and batch groups) are put into a canonical order before a chunk is
    /// created. The order of chunk items is derived from the traversal of the chunk group, which
    /// differs between chunk groups (e.g. when they enter an import cycle at different modules).
    /// Without a canonical order, chunk groups that share the same chunk items would create
    /// distinct (but equivalent) chunks, each generating and emitting the same code.
    canonical_order: bool,
}

// The key an element (a chunk item, a batch or a batch group) is sorted by is the asset ident of a
// representative chunk item: the item itself, or the first item of the batch / batch group. Empty
// batches (and batch groups) have no key. They contribute no code, so they are dropped.

async fn item_sort_key(item: &ChunkItemOrBatchWithInfo) -> Result<Option<RcStr>> {
    Ok(match item {
        ChunkItemOrBatchWithInfo::ChunkItem { asset_ident, .. } => Some(asset_ident.clone()),
        ChunkItemOrBatchWithInfo::Batch { batch, .. } => batch_sort_key(**batch).await?,
    })
}

async fn batch_sort_key(batch: Vc<ChunkItemBatchWithAsyncModuleInfo>) -> Result<Option<RcStr>> {
    Ok(match batch.await?.chunk_items.first() {
        Some(item) => Some(item.chunk_item.asset_ident().to_string().owned().await?),
        None => None,
    })
}

async fn batch_group_sort_key(batch_group: Vc<ChunkItemBatchGroup>) -> Result<Option<RcStr>> {
    for item in &batch_group.await?.items {
        let key = match *item {
            ChunkItemOrBatchWithAsyncModuleInfo::ChunkItem(item) => {
                Some(item.chunk_item.asset_ident().to_string().owned().await?)
            }
            ChunkItemOrBatchWithAsyncModuleInfo::Batch(batch) => batch_sort_key(*batch).await?,
        };
        if key.is_some() {
            return Ok(key);
        }
    }
    Ok(None)
}

/// Sorts `elements` by their `keys`, dropping the elements without a key (which are empty).
///
/// The keys of the elements of one chunk are unique: a module is part of at most one element of a
/// chunk (batches and batch groups are disjoint, see `sort_batch_groups`), and
/// [`ChunkItem::asset_ident`] must uniquely identify a chunk item at runtime, as it's the source of
/// its module id. With debug assertions enabled, a duplicate key is an error (rather than a panic,
/// as the keys are read from different cells, which can transiently disagree during
/// recomputation). Without them, the check is skipped and duplicates are kept in an unspecified
/// order.
fn sort_canonically<T>(elements: &mut Vec<T>, keys: Vec<Option<RcStr>>) -> Result<()> {
    // Sort indices rather than the (potentially large) elements, then permute once.
    let mut order = (0..u32::try_from(keys.len())?)
        .filter(|&i| keys[i as usize].is_some())
        .collect::<Vec<_>>();
    order.sort_unstable_by(|&a, &b| keys[a as usize].cmp(&keys[b as usize]));
    if cfg!(debug_assertions)
        && let Some(pair) = order
            .windows(2)
            .find(|pair| keys[pair[0] as usize] == keys[pair[1] as usize])
    {
        bail!(
            "chunk elements must have unique sort keys, but {:?} is duplicated",
            keys[pair[0] as usize]
        );
    }
    let mut slots = elements.drain(..).map(Some).collect::<Vec<_>>();
    elements.extend(order.into_iter().filter_map(|i| slots[i as usize].take()));
    Ok(())
}

async fn sort_chunk_items(chunk_items: &mut Vec<&'_ ChunkItemOrBatchWithInfo>) -> Result<()> {
    let keys = chunk_items
        .iter()
        .map(|item| item_sort_key(item))
        .try_join()
        .await?;
    sort_canonically(chunk_items, keys)
}

/// Sorts the batch groups of a chunk. Their order doesn't affect the generated code: batch groups
/// are formed per chunk group bitset (see `compute_module_batches`), and every module has exactly
/// one bitset, so the batch groups of a chunk are disjoint. The lookup map that `batch_info` builds
/// from them therefore doesn't depend on their order.
async fn sort_batch_groups(batch_groups: &mut Vec<ResolvedVc<ChunkItemBatchGroup>>) -> Result<()> {
    let keys = batch_groups
        .iter()
        .map(|batch_group| batch_group_sort_key(**batch_group))
        .try_join()
        .await?;
    sort_canonically(batch_groups, keys)
}

fn build_chunk(
    chunk_items: Vec<&'_ ChunkItemOrBatchWithInfo>,
    batch_groups: Vec<ResolvedVc<ChunkItemBatchGroup>>,
    component_chunks: Vec<ResolvedVc<Box<dyn Chunk>>>,
    split_context: &SplitContext<'_>,
) -> Vc<Box<dyn Chunk>> {
    split_context.ty.chunk(
        *split_context.chunking_context,
        chunk_items
            .into_iter()
            .map(|item| match item {
                ChunkItemOrBatchWithInfo::ChunkItem { chunk_item, .. } => {
                    ChunkItemOrBatchWithAsyncModuleInfo::ChunkItem(*chunk_item)
                }
                &ChunkItemOrBatchWithInfo::Batch { batch, .. } => {
                    ChunkItemOrBatchWithAsyncModuleInfo::Batch(batch)
                }
            })
            .collect(),
        batch_groups.into_boxed_slice(),
        component_chunks.into_boxed_slice(),
    )
}

/// The chunk items and batch groups that make up one component chunk of a merged chunk.
type ComponentChunkItems<'l> = (
    Vec<&'l ChunkItemOrBatchWithInfo>,
    Vec<ResolvedVc<ChunkItemBatchGroup>>,
);

/// One original (pre-merge) chunk that is part of a (merged) chunk. A merged chunk can also expose
/// them as individual component chunks for cache-aware loading at runtime.
struct ChunkComponent<'l> {
    size: usize,
    chunk_items: Vec<&'l ChunkItemOrBatchWithInfo>,
    batch_groups: SmallVec<[ResolvedVc<ChunkItemBatchGroup>; 1]>,
}

/// Groups the `components` of a merged chunk into component chunks. Components smaller than
/// `min_component_chunk_size` are folded into a single remainder component chunk. Returns `None`
/// when there would be less than two component chunks, since that has no benefit.
fn split_into_component_chunks<'l>(
    components: Vec<ChunkComponent<'l>>,
    min_component_chunk_size: usize,
) -> Option<Vec<ComponentChunkItems<'l>>> {
    // A single original part can't benefit from splitting.
    if components.len() <= 1 {
        return None;
    }
    let mut component_chunks: Vec<ComponentChunkItems<'l>> = Vec::new();
    let mut remainder_items: Vec<&'l ChunkItemOrBatchWithInfo> = Vec::new();
    let mut remainder_batch_groups = FxIndexSet::default();
    for part in components {
        if part.size >= min_component_chunk_size {
            component_chunks.push((part.chunk_items, part.batch_groups.into_vec()));
        } else {
            // we create a "remainder" chunk with smaller component chunks so that
            // an entire chunk can be loaded by loading all of its component chunks
            remainder_items.extend(part.chunk_items);
            remainder_batch_groups.extend(part.batch_groups);
        }
    }

    // TODO (@sampoder): handle the case where there are many the component chunks
    // that are only slightly smaller than the min_component_chunk_size. this may
    // mean that there is no benefit to component chunking.
    if !remainder_items.is_empty() {
        component_chunks.push((
            remainder_items,
            remainder_batch_groups.into_iter().collect(),
        ));
    }
    // A split is only worthwhile if it yields more than one component chunk.
    if component_chunks.len() <= 1 {
        None
    } else {
        Some(component_chunks)
    }
}

/// Creates a chunk with the given `chunk_items. `key` should be unique.
///
/// `components` are the original chunks a merged chunk was created from. When component chunks are
/// enabled in the `split_context`, they are also emitted as component chunks of the chunk.
#[tracing::instrument(level = Level::TRACE, skip_all, fields(key = display(key)))]
async fn make_chunk(
    mut chunk_items: Vec<&'_ ChunkItemOrBatchWithInfo>,
    mut batch_groups: Vec<ResolvedVc<ChunkItemBatchGroup>>,
    components: Vec<ChunkComponent<'_>>,
    key: &mut String,
    split_context: &mut SplitContext<'_>,
) -> Result<()> {
    let components = split_context
        .min_component_chunk_size
        .and_then(|min_component_chunk_size| {
            split_into_component_chunks(components, min_component_chunk_size)
        })
        .unwrap_or_default();
    if split_context.canonical_order {
        sort_chunk_items(&mut chunk_items).await?;
        sort_batch_groups(&mut batch_groups).await?;
    }
    let mut component_chunks = Vec::with_capacity(components.len());
    for (mut component_items, mut component_batch_groups) in components {
        if split_context.canonical_order {
            sort_chunk_items(&mut component_items).await?;
            sort_batch_groups(&mut component_batch_groups).await?;
        }
        component_chunks.push(
            build_chunk(
                component_items,
                component_batch_groups,
                Vec::new(),
                split_context,
            )
            .to_resolved()
            .await?,
        );
    }
    let chunk = build_chunk(chunk_items, batch_groups, component_chunks, split_context);
    split_context.chunks.push(chunk);
    Ok(())
}
