use std::{cmp::Reverse, hash::Hash, sync::LazyLock};

use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use either::Either;
use indexmap::map::Entry;
use petgraph::{algo::tarjan_scc, graphmap::DiGraphMap};
use rustc_hash::{FxHashMap, FxHashSet};
use tracing::Instrument;
use turbo_bitset::Bitset;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    CellId, FxIndexMap, FxIndexSet, NonLocalValue, OrderedAutoSet, RawVc, ReadRef, ResolvedVc,
    TaskId, TaskInput, TryJoinIterExt, ValueToString, Vc, VcValueType, debug::ValueDebugFormat,
    turbofmt,
};
use turbo_tasks_hash::Xxh3Hash64Hasher;

use crate::{
    chunk::{ChunkingType, worker_type::WorkerType},
    emit_collect::CollectingModule,
    module::{ActivatableModule, Module},
    module_graph::{GraphTraversalAction, ModuleGraph, RefData, collect::CollectedModules},
};

#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ModuleToChunkGroups(FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>);

/// See [`ChunkGroupInfo::chunk_group_ident_hashes`].
#[turbo_tasks::value(transparent)]
pub struct ChunkGroupIdentHashes(#[bincode(fixint)] Vec<u64>);

/// The modules that are in the same chunk groups, see
/// [`ChunkGroupInfo::module_ident_hashes_by_chunk_groups`].
#[derive(Debug, Clone, PartialEq, Eq, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub struct ModulesInChunkGroups {
    pub chunk_groups: Bitset,
    /// The wrapping sum of the [`chunk_group_ident_hash`]es of the idents of the modules.
    #[bincode(fixint)]
    pub ident_hash_sum: u64,
    #[bincode(fixint)]
    pub count: u64,
}

#[turbo_tasks::value(transparent)]
pub struct ModuleIdentHashesByChunkGroups(Vec<ModulesInChunkGroups>);

/// The identity of a chunk group: its interned [`ChunkGroupKey`].
///
/// Chunk group indices shift whenever a chunk group is added or removed earlier in the order; a
/// key doesn't, so task inputs that name chunk groups use ids. [`ChunkGroupId::new`] interns a key
/// through the `intern_chunk_group_key` task, which is determined by the key, so two chunk groups
/// have the same id exactly when they have the same key. Unlike a hash, ids can't collide, and
/// interning a key needs no [`ChunkGroupInfo`].
///
/// Stored as the task id of that `intern_chunk_group_key` task, 4 bytes instead of the 8 of a
/// [`ResolvedVc`]. This relies on [`InternedChunkGroupKey`] being the only cell of the task, which
/// [`ChunkGroupId::new`] checks.
///
/// The ordering of ids (by task id) is only stable within one cache, so nothing observable may
/// depend on it. Output names use [`ChunkGroupInfo::chunk_group_id_to_name_hash`] instead.
#[turbo_tasks::task_input]
#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, PartialOrd, Ord, Encode, Decode)]
pub struct ChunkGroupId(InterningTaskId);

/// The id of an [`intern_chunk_group_key`] task. Unlike a bare [`TaskId`], it reports the task's
/// transience as a task input: the key of a transient task (one with a transient module) is
/// transient, and so must be every task that takes its id as an input.
#[derive(
    Debug, Clone, Copy, Hash, PartialEq, Eq, PartialOrd, Ord, Encode, Decode, NonLocalValue,
)]
struct InterningTaskId(TaskId);

impl TaskInput for InterningTaskId {
    const MAY_NEED_RESOLVE: bool = false;

    fn is_transient(&self) -> bool {
        self.0.is_transient()
    }
}

impl ChunkGroupId {
    /// The cell an [`intern_chunk_group_key`] task stores its key in.
    fn cell_id() -> CellId {
        CellId::new(
            <InternedChunkGroupKey as VcValueType>::get_value_type_id(),
            0,
        )
    }

    /// The id of the chunk group `key`, whether or not a graph contains it.
    pub async fn new(key: ChunkGroupKey) -> Result<Self> {
        let interned = intern_chunk_group_key(key).to_resolved().await?;
        match Vc::into_raw(*interned).as_task_cell() {
            Some((task, cell)) if cell == Self::cell_id() => Ok(Self(InterningTaskId(task))),
            _ => bail!("a chunk group key must be the only cell of its task, got {interned:?}"),
        }
    }

    /// The key of the chunk group.
    pub async fn key(self) -> Result<ReadRef<InternedChunkGroupKey>> {
        let interned: ResolvedVc<InternedChunkGroupKey> =
            ResolvedVc::try_from(RawVc::task_cell(self.0.0, Self::cell_id()))?;
        interned.await
    }

    /// See [`ChunkGroupKey::debug_str`].
    pub async fn debug_str(self) -> Result<String> {
        self.key().await?.debug_str().await
    }
}

/// See [`ChunkGroupId`]. Only created by [`intern_chunk_group_key`].
#[turbo_tasks::value(transparent)]
pub struct InternedChunkGroupKey(ChunkGroupKey);

/// Interns `key`: the task (and so its id) is determined by the key.
#[turbo_tasks::function]
fn intern_chunk_group_key(key: ChunkGroupKey) -> Vc<InternedChunkGroupKey> {
    Vc::cell(key)
}

/// The [`ChunkGroupId`] of every chunk group, indexed like [`ChunkGroupInfo::chunk_groups`]. A
/// keyed `Vec`: read one with `get(&index)`, where `index` is a `usize`.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ChunkGroupIds(Vec<ChunkGroupId>);

/// Maps a [`ChunkGroupId`] to the index of its chunk group. See
/// [`ChunkGroupInfo::chunk_group_id_to_index`].
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ChunkGroupIdToIndex(FxHashMap<ChunkGroupId, u32>);

/// The [`ChunkGroupId`]s of the chunk groups of a module graph. See
/// [`ChunkGroupInfo::chunk_group_ids_in_graph`].
///
/// Unlike [`ChunkGroupIdToIndex`], an entry carries no value, so a keyed read of an id is only
/// invalidated when that chunk group is added to or removed from the graph, not when the chunk
/// groups are renumbered.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ChunkGroupIdsInGraph(FxHashSet<ChunkGroupId>);

/// Maps a [`ChunkGroupId`] to its [`chunk_group_ident_hash`]. See
/// [`ChunkGroupInfo::chunk_group_id_to_name_hash`].
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ChunkGroupIdToNameHash(FxHashMap<ChunkGroupId, u64>);

/// Sorts and deduplicates chunk group identities, so equal sets compare equal. The order (by task
/// id) is only meaningful within one cache.
pub fn sort_chunk_group_ids(idents: &mut Vec<ChunkGroupId>) {
    idents.sort_unstable();
    idents.dedup();
}

/// A set of chunk groups of one [`ModuleGraph`], identified by [`ChunkGroupId`] rather than by
/// index.
///
/// A task input holding an index [`Bitset`] gets a new identity whenever the chunk groups are
/// renumbered, even though the set itself is unchanged, and so does everything derived from it.
/// Task inputs use this instead and resolve it to the current indices with
/// [`ChunkGroupIdSet::to_bitset`].
#[turbo_tasks::task_input]
#[derive(Debug, Clone, Hash, PartialEq, Eq, Encode, Decode)]
pub struct ChunkGroupIdSet {
    module_graph: ResolvedVc<ModuleGraph>,
    /// Sorted and deduplicated, see [`sort_chunk_group_ids`].
    ids: Box<[ChunkGroupId]>,
}

impl ChunkGroupIdSet {
    pub fn from_ids(module_graph: ResolvedVc<ModuleGraph>, mut idents: Vec<ChunkGroupId>) -> Self {
        sort_chunk_group_ids(&mut idents);
        Self {
            module_graph,
            ids: idents.into_boxed_slice(),
        }
    }

    /// Converts the index set `chunk_groups` of `module_graph`, given all of that graph's
    /// [`ChunkGroupInfo::chunk_group_ids`].
    pub fn from_bitset(
        module_graph: ResolvedVc<ModuleGraph>,
        chunk_groups: &Bitset,
        chunk_group_ids: &[ChunkGroupId],
    ) -> Result<Self> {
        let idents = chunk_groups
            .iter()
            .map(|index| {
                chunk_group_ids
                    .get(index as usize)
                    .copied()
                    .with_context(|| format!("chunk group {index} is out of range"))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Self::from_ids(module_graph, idents))
    }

    pub fn module_graph(&self) -> ResolvedVc<ModuleGraph> {
        self.module_graph
    }

    pub fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }

    /// The ids, sorted and deduplicated.
    pub fn ids(&self) -> &[ChunkGroupId] {
        &self.ids
    }

    /// The chunk groups as indices into the current [`ChunkGroupInfo`] of the graph. Every member
    /// must be a chunk group of the graph.
    pub async fn to_bitset(&self) -> Result<Bitset> {
        chunk_group_ids_to_bitset(self.module_graph, &self.ids, UnknownChunkGroups::Error).await
    }
}

/// What [`chunk_group_ids_to_bitset`] does with an identity that isn't a chunk group of the
/// graph.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnknownChunkGroups {
    /// Fail. With eventual consistency this is transient: the caller is recomputed once the
    /// graph is consistent again.
    Error,
    /// Leave it out. For availability this is the conservative direction: it can only lead to a
    /// module being emitted again, never to one being omitted.
    Skip,
}

/// Resolves chunk group identities to indices into the current [`ChunkGroupInfo`] of
/// `module_graph`.
///
/// Reads the whole [`ChunkGroupIdToIndex`] map, one dependency, rather than one keyed read per
/// member: every keyed read is persisted as a forward edge in the reader and a reverse edge on the
/// map, which for batches and availabilities with many members costs far more cache than the
/// narrower invalidation saves. A renumbering changes most of these results anyway, and when
/// nothing is renumbered the recomputed bitset is equal and doesn't propagate.
pub async fn chunk_group_ids_to_bitset(
    module_graph: ResolvedVc<ModuleGraph>,
    idents: &[ChunkGroupId],
    unknown: UnknownChunkGroups,
) -> Result<Bitset> {
    let indices = module_graph
        .chunk_group_info()
        .chunk_group_id_to_index()
        .await?;
    let mut chunk_groups = Bitset::new();
    for ident in idents {
        match indices.get(ident) {
            Some(index) => {
                chunk_groups.insert(*index);
            }
            None if unknown == UnknownChunkGroups::Skip => {}
            None => {
                bail!(
                    "chunk group {} is not part of the module graph",
                    ident.debug_str().await?
                );
            }
        }
    }
    Ok(chunk_groups)
}

/// See [`chunk_group_id_set_of_indices`].
#[turbo_tasks::value(transparent)]
pub struct ChunkGroupIdSetValue(ChunkGroupIdSet);

/// The identities of the chunk groups `chunk_groups` (indices) of `module_graph`.
///
/// A task of its own, so the caller depends on this one result rather than on the whole
/// [`ChunkGroupIds`] table or on one keyed entry per member. When chunk groups are added
/// without renumbering these, the result is equal and the caller isn't invalidated.
#[turbo_tasks::function]
pub async fn chunk_group_id_set_of_indices(
    module_graph: ResolvedVc<ModuleGraph>,
    chunk_groups: Bitset,
) -> Result<Vc<ChunkGroupIdSetValue>> {
    let idents = module_graph.chunk_group_info().chunk_group_ids().await?;
    Ok(Vc::cell(ChunkGroupIdSet::from_bitset(
        module_graph,
        &chunk_groups,
        &idents,
    )?))
}

/// The hash of a [`ChunkGroupKey::ident_str`], i.e. of the identity of one chunk group.
pub fn chunk_group_ident_hash(ident: &str) -> u64 {
    let mut hasher = Xxh3Hash64Hasher::new();
    hasher.write_value(ident);
    hasher.finish()
}

/// The index of a chunk group in [`ChunkGroupInfo::chunk_groups`] and its id. Read its key with
/// [`ChunkGroupId::key`].
#[turbo_tasks::value]
pub struct ChunkGroupSummary {
    pub index: u32,
    pub id: ChunkGroupId,
}

#[turbo_tasks::value(transparent)]
pub struct ChunkGroupSummaries(Vec<ChunkGroupSummary>);

#[turbo_tasks::value(transparent)]
pub struct OptionChunkGroupSummary(Option<ChunkGroupSummary>);

/// Indices of chunk groups in [`ChunkGroupInfo::chunk_groups`].
#[turbo_tasks::value(transparent)]
pub struct ChunkGroupIndices(Vec<u32>);

/// The parts of an [`crate::chunk::availability_info::AvailabilityInfo`] that chunking an async
/// chunk group can observe, including everything that is chunked from it (nested async chunk
/// groups).
///
/// Chunking only asks whether one of [`Self::observed_chunk_groups`] intersects the available
/// chunk groups. Two availabilities that give the same answers for all of them produce the same
/// chunks. Async loaders use this to avoid being keyed by availability they never look at, which
/// would make them unique per parent chunk group.
#[derive(Debug, Default, Clone, PartialEq, Eq, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub struct AsyncLoaderRelevantChunkGroups {
    /// The distinct chunk group sets the chunking tests against the available chunk groups: the
    /// chunk groups of every module it visits and of every async loader it creates. Sorted by
    /// content.
    pub observed_chunk_groups: Vec<Bitset>,
    /// The union of [`Self::observed_chunk_groups`].
    pub chunk_groups: Bitset,
    /// Whether the chunking visits a collecting module, which reads the entry group of the
    /// availability.
    pub reaches_collecting_module: bool,
    /// Whether the chunking reaches an async chunk group of an
    /// [`crate::module::ActivatableModule`]. The observed sets stop at such a chunk group, but the
    /// availability is passed on to it as is, and chunking behind it may test sets that aren't
    /// observed here. So [`Self::canonicalize`] only removes chunk groups instead of producing a
    /// canonical value.
    pub reaches_activatable: bool,
}

impl AsyncLoaderRelevantChunkGroups {
    /// Whether the async loader needs the entry group of the availability: chunking visits a
    /// collecting module, or reaches an activatable chunk group, behind which one can appear.
    pub fn needs_entry_group(&self) -> bool {
        self.reaches_collecting_module || self.reaches_activatable
    }

    /// A replacement for `available` that answers every observed test the same way.
    ///
    /// Usually it is canonical: everything in [`Self::chunk_groups`] except the members of observed
    /// sets that `available` misses. A set that `available` hits keeps `set ∩ available` (those
    /// chunk groups are in no missed set), and a missed set loses all of its members. The result
    /// only depends on which sets are hit, so availabilities that make the same modules available
    /// map to the same value. It can contain chunk groups that are not in `available`.
    ///
    /// With [`Self::reaches_activatable`], it is `available ∩ chunk_groups` instead: a subset of
    /// `available`, so tests that aren't observed here can only lose availability (which emits a
    /// module again), never gain it.
    pub fn canonicalize(&self, available: &Bitset) -> Bitset {
        if self.reaches_activatable {
            return &self.chunk_groups & available;
        }
        let mut missed = Bitset::new();
        for observed in &self.observed_chunk_groups {
            if observed.is_disjoint(available) {
                missed |= observed;
            }
        }
        &self.chunk_groups - &missed
    }
}

/// [`AsyncLoaderRelevantChunkGroups`] for each async chunk group, keyed by the module the async
/// chunk group is created for (the `m` of [`ChunkGroupKey::Async`]). It is computed together with
/// the chunk groups in [`compute_chunk_group_info`]. A module has no entry if it has no async chunk
/// group in this graph, if it is an [`crate::module::ActivatableModule`], or if the chunking of its
/// async chunk group can't be fully determined (an opaque subgraph). Its async loader then keeps
/// the given availability.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct AsyncLoaderRelevantChunkGroupsMap(
    FxHashMap<ResolvedVc<Box<dyn Module>>, AsyncLoaderRelevantChunkGroups>,
);

/// The chunk groups by index, in index order. A keyed cell, so a reader of one chunk group (e.g.
/// chunking that group) only depends on that entry: adding or changing another chunk group doesn't
/// invalidate it. Keyed by index, so renumbering the chunk groups changes the affected keys.
///
/// Indexed like every other chunk-group index ([`ChunkGroupInfo::module_chunk_groups`],
/// [`ChunkGroupInfo::chunk_group_id_to_index`], ...). A keyed `Vec`: read one chunk group with
/// `get(&index)`, where `index` is a `usize`.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ChunkGroupsByIndex(Vec<ChunkGroup>);

/// Returns the chunk group at `index` of the [`ChunkGroupsByIndex`] `chunk_groups`, for an index
/// read from another cell of the same [`ChunkGroupInfo`].
///
/// [`compute_chunk_group_info`] creates all of these cells in one execution, but an eventually
/// consistent reader can pair this cell with another one from a newer execution while it
/// recomputes, so the index can be out of range. The reader depends on both and is recomputed once
/// both are updated, so an error here is transient, but indexing would panic.
pub fn chunk_group_at(chunk_groups: &[ChunkGroup], index: usize) -> Result<&ChunkGroup> {
    chunk_groups.get(index).with_context(|| {
        format!(
            "chunk group index {index} is out of range ({} chunk groups)",
            chunk_groups.len()
        )
    })
}

#[turbo_tasks::value]
pub struct ChunkGroupInfo {
    pub module_chunk_groups: ResolvedVc<ModuleToChunkGroups>,
    /// For each async module, the chunk groups that contain its async loader.
    pub async_loader_chunk_groups: ResolvedVc<ModuleToChunkGroups>,
    /// For each async module, the parts of an availability that chunking its async chunk group
    /// can observe. See [`AsyncLoaderRelevantChunkGroups`].
    pub async_loader_relevant_chunk_groups: ResolvedVc<AsyncLoaderRelevantChunkGroupsMap>,
    /// The chunk groups by index, see [`ChunkGroupsByIndex`]. Read one chunk group with
    /// [`Vc::get`] (or [`ChunkGroupInfo::get_chunk_group`]) to depend only on that group.
    pub chunk_groups: ResolvedVc<ChunkGroupsByIndex>,
    /// The key of each chunk group, indexed like `chunk_groups`. Ordered, so that equality is
    /// order-sensitive: a recomputation that only renumbers the chunk groups must not compare
    /// equal and keep the old order, while the bitsets in `module_chunk_groups` and the indices in
    /// `chunk_group_id_to_index` use the new numbering. It is also what makes the whole
    /// `ChunkGroupInfo` compare unequal when the set or the numbering of chunk groups changes (the
    /// other fields are cells of the same task, which keep their identity).
    #[turbo_tasks(unsafe_ignore)]
    pub chunk_group_keys: OrderedAutoSet<ChunkGroupKey>,
    /// The id of each chunk group, indexed like `chunk_groups`. See [`ChunkGroupIds`].
    pub chunk_group_ids: ResolvedVc<ChunkGroupIds>,
    /// The index of each chunk group by id, see [`ChunkGroupIdToIndex`].
    pub chunk_group_id_to_index: ResolvedVc<ChunkGroupIdToIndex>,
    /// The ids of the chunk groups, see [`ChunkGroupIdsInGraph`].
    pub chunk_group_ids_in_graph: ResolvedVc<ChunkGroupIdsInGraph>,
    /// In its own cell, so chunking, which only needs the heuristics, doesn't depend on the whole
    /// `ChunkGroupInfo`.
    pub chunking_heuristics: ResolvedVc<ChunkingHeuristicsInfo>,
}

/// Chunking heuristics computed by [`compute_chunk_group_info`]. `clusters` is indexed by
/// chunk-group index (same length and order as [`ChunkGroupInfo::chunk_groups`]); `priority_routes`
/// is a set of those indices.
#[turbo_tasks::value]
#[derive(Debug, Default, Clone)]
pub struct ChunkingHeuristicsInfo {
    /// For each chunk group (by index), the set of cluster IDs it belongs to. A cluster ID is the
    /// index of a configured cluster. A route's chunk group carries that route's clusters; chunk
    /// groups it pulls in inherit them.
    ///
    /// Example: `clusters[5] = [0, 2]` — chunk group 5 is part of clusters 0 and 2.
    pub clusters: Vec<Vec<u16>>,
    /// The set of chunk-group indices that belong to a priority route: the priority
    /// routes themselves, plus every chunk group they pull in.
    ///
    /// Example: `priority_routes = {3, 7}` — chunk groups 3 and 7 are served by a priority
    /// route; any group not in the set (e.g. 4) is not.
    pub priority_routes: Bitset,
}

#[turbo_tasks::value_impl]
impl ChunkGroupInfo {
    #[turbo_tasks::function]
    pub fn module_chunk_groups(&self) -> Vc<ModuleToChunkGroups> {
        *self.module_chunk_groups
    }

    /// The modules grouped by the chunk groups that contain them, with the identity of each group
    /// of modules. Computed once per graph, so that identifying the modules of an availability
    /// only needs to visit each distinct set of chunk groups, not each module.
    #[turbo_tasks::function]
    pub async fn module_ident_hashes_by_chunk_groups(
        &self,
    ) -> Result<Vc<ModuleIdentHashesByChunkGroups>> {
        let module_chunk_groups = self.module_chunk_groups.await?;
        let hashes = module_chunk_groups
            .iter()
            .map(async |(module, chunk_groups)| {
                Ok((
                    chunk_groups,
                    chunk_group_ident_hash(&module.ident().to_string().await?),
                ))
            })
            .try_join()
            .await?;
        let mut by_chunk_groups = FxIndexMap::<&Bitset, (u64, u64)>::default();
        for (chunk_groups, hash) in hashes {
            let (sum, count) = by_chunk_groups.entry(chunk_groups).or_default();
            *sum = sum.wrapping_add(hash);
            *count += 1;
        }
        Ok(Vc::cell(
            by_chunk_groups
                .into_iter()
                .map(
                    |(chunk_groups, (ident_hash_sum, count))| ModulesInChunkGroups {
                        chunk_groups: chunk_groups.clone(),
                        ident_hash_sum,
                        count,
                    },
                )
                .collect(),
        ))
    }

    /// The keyed async module -> chunk groups containing its loader map. Read a single entry
    /// from it with [`Vc::get`] to depend only on that module rather than on all of
    /// [`ChunkGroupInfo`].
    #[turbo_tasks::function]
    pub fn async_loader_chunk_groups(&self) -> Vc<ModuleToChunkGroups> {
        *self.async_loader_chunk_groups
    }

    /// The chunk groups as a keyed `Vec` (keyed by index), see [`ChunkGroupsByIndex`].
    #[turbo_tasks::function]
    pub fn chunk_groups(&self) -> Vc<ChunkGroupsByIndex> {
        *self.chunk_groups
    }

    /// The chunking heuristics, without depending on the rest of [`ChunkGroupInfo`].
    #[turbo_tasks::function]
    pub fn chunking_heuristics(&self) -> Vc<ChunkingHeuristicsInfo> {
        *self.chunking_heuristics
    }

    /// The keyed async module -> [`AsyncLoaderRelevantChunkGroups`] map. Read a single entry from
    /// it with [`Vc::get`] to depend only on that module rather than on all of [`ChunkGroupInfo`].
    #[turbo_tasks::function]
    pub fn async_loader_relevant_chunk_groups(&self) -> Vc<AsyncLoaderRelevantChunkGroupsMap> {
        *self.async_loader_relevant_chunk_groups
    }

    /// A hash of the identity of every chunk group, indexed like [`ChunkGroupInfo::chunk_groups`]:
    /// [`chunk_group_ident_hash`] of [`ChunkGroupKey::ident_str`].
    ///
    /// Unlike a [`ChunkGroupId`], these hashes are derived from content only, so they are the
    /// same in every cache. Output names use them, through
    /// [`ChunkGroupInfo::chunk_group_id_to_name_hash`]: each chunk group is rendered once per
    /// graph, not once for every availability that contains it.
    #[turbo_tasks::function]
    pub async fn chunk_group_ident_hashes(&self) -> Result<Vc<ChunkGroupIdentHashes>> {
        let hashes = self
            .chunk_group_keys
            .iter()
            .map(async |key| Ok(chunk_group_ident_hash(&key.ident_str().await?)))
            .try_join()
            .await?;
        Ok(Vc::cell(hashes))
    }

    /// The [`ChunkGroupId`] of every chunk group, indexed like [`ChunkGroupInfo::chunk_groups`].
    #[turbo_tasks::function]
    pub fn chunk_group_ids(&self) -> Vc<ChunkGroupIds> {
        *self.chunk_group_ids
    }

    /// The inverse of [`ChunkGroupInfo::chunk_group_ids`], in a keyed cell, so resolving a few
    /// ids to indices only depends on those entries.
    #[turbo_tasks::function]
    pub fn chunk_group_id_to_index(&self) -> Vc<ChunkGroupIdToIndex> {
        *self.chunk_group_id_to_index
    }

    /// The ids of the chunk groups of the graph, in a keyed cell, so checking whether a chunk
    /// group is part of the graph only depends on its own entry.
    #[turbo_tasks::function]
    pub fn chunk_group_ids_in_graph(&self) -> Vc<ChunkGroupIdsInGraph> {
        *self.chunk_group_ids_in_graph
    }

    /// The [`chunk_group_ident_hash`] of each [`ChunkGroupId`], in a keyed cell.
    #[turbo_tasks::function]
    pub async fn chunk_group_id_to_name_hash(self: Vc<Self>) -> Result<Vc<ChunkGroupIdToNameHash>> {
        let idents = self.chunk_group_ids().await?;
        let hashes = self.chunk_group_ident_hashes().await?;
        let map = idents
            .iter()
            .zip(hashes.iter())
            .map(|(&ident, &hash)| (ident, hash))
            .collect();
        Ok(Vc::cell(map))
    }

    /// Returns the exact chunk groups that contain `module`, as derived while traversing the module
    /// graph.
    ///
    /// Only depends on the entries of `module` and of its chunk groups, not on the whole
    /// [`ChunkGroupInfo`].
    #[turbo_tasks::function]
    pub async fn get_chunk_groups_for_module(
        self: Vc<Self>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<ChunkGroupSummaries>> {
        let Some(groups) = self.module_chunk_groups().get(&module).await? else {
            return Ok(Vc::cell(Vec::new()));
        };
        let ids = self.chunk_group_ids().keyed_reader().await?;
        let result = groups
            .iter()
            .map(|index| {
                Ok(ChunkGroupSummary {
                    index,
                    id: *ids
                        .get(&(index as usize))
                        .with_context(|| format!("chunk group index {index} is out of range"))?,
                })
            })
            .collect::<Result<_>>()?;
        drop(ids);
        Ok(Vc::cell(result))
    }

    /// Returns the indices of the chunk groups containing loaders of `module`, including their
    /// transitive importers across async boundaries. Non-async groups terminate a path; an async
    /// cycle is visited only once.
    ///
    /// Only depends on the entries it visits, not on the whole [`ChunkGroupInfo`].
    #[turbo_tasks::function]
    pub async fn get_async_loader_ancestor_chunk_groups(
        self: Vc<Self>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<ChunkGroupIndices>> {
        let loaders = self.async_loader_chunk_groups().keyed_reader().await?;
        let chunk_groups = self.chunk_groups().keyed_reader().await?;
        let mut pending = vec![module];
        let mut visited = FxHashSet::default();
        let mut groups = FxIndexSet::default();
        while let Some(module) = pending.pop() {
            if !visited.insert(module) {
                continue;
            }
            if let Some(indices) = loaders.get(&module) {
                for index in indices.iter() {
                    if !groups.insert(index) {
                        continue;
                    }
                    let chunk_group = keyed_chunk_group_at(&chunk_groups, index as usize)?;
                    if let ChunkGroupKey::Async(parent_module) = chunk_group.key() {
                        pending.push(*parent_module);
                    }
                }
            }
        }
        drop(chunk_groups);
        drop(loaders);
        Ok(Vc::cell(groups.into_iter().collect()))
    }

    /// Returns the shared merged chunk group with `merge_tag` that `parent` is the parent of, if
    /// the graph produced one.
    ///
    /// A merge tag collects everything reachable through the tagged shared references of one
    /// parent group into a single group, so there is at most one such group per parent and tag.
    ///
    /// Only depends on the entries of that key and that chunk group.
    #[turbo_tasks::function]
    pub async fn get_shared_merged_chunk_group(
        self: Vc<Self>,
        parent: ChunkGroupId,
        merge_tag: RcStr,
    ) -> Result<Vc<OptionChunkGroupSummary>> {
        let id = ChunkGroupId::new(ChunkGroupKey::SharedMerged { parent, merge_tag }).await?;
        let index = self.chunk_group_id_to_index().get(&id).await?;
        Ok(Vc::cell(
            index.map(|index| ChunkGroupSummary { index: *index, id }),
        ))
    }
}

/// Like [`chunk_group_at`], for a keyed reader (which only depends on the entries it reads).
fn keyed_chunk_group_at(
    chunk_groups: &turbo_tasks::KeyedReadRef<ChunkGroupsByIndex>,
    index: usize,
) -> Result<&ChunkGroup> {
    chunk_groups
        .get(&index)
        .with_context(|| format!("chunk group index {index} is out of range"))
}

impl ChunkGroupInfo {
    /// Returns the index of the chunk group identified by `key` in
    /// [`ChunkGroupInfo::chunk_groups`].
    ///
    /// Interns `key` and looks its id up in the keyed [`ChunkGroupIdToIndex`] cell, so the caller
    /// depends only on the queried chunk group: adding or changing an unrelated chunk group does
    /// not invalidate it.
    ///
    /// This is deliberately *not* a `turbo_tasks::function`. Making it one would create a separate
    /// task per key argument, which is exactly the per-chunk-group overhead the keyed cell is meant
    /// to avoid; the single argument-less [`ChunkGroupInfo::chunk_group_id_to_index`] task is what
    /// provides the caching.
    pub async fn get_index_of(self: Vc<Self>, key: ChunkGroupKey) -> Result<usize> {
        let id = ChunkGroupId::new(key).await?;
        if let Some(index) = self.chunk_group_id_to_index().get(&id).await? {
            Ok(*index as usize)
        } else if cfg!(debug_assertions) {
            // Only taken on the failure path, so the happy path keeps its narrow dependency.
            let chunk_groups = self.chunk_groups().await?;
            bail!(
                "Couldn't find chunk group index for {} in {}",
                id.debug_str().await?,
                chunk_groups
                    .iter()
                    .map(|c| c.debug_str())
                    .try_join()
                    .await?
                    .join(", ")
            )
        } else {
            bail!("Couldn't find chunk group index")
        }
    }

    /// Returns the registered chunk group identified by `key`.
    ///
    /// Chunking takes a [`ChunkGroupKey`] and resolves the group here, so a group's contents (e.g.
    /// the entries of a merged group) always come from the module graph rather than the caller.
    ///
    /// Only depends on the entries of that key and that chunk group, not on the whole
    /// `ChunkGroupInfo`.
    pub async fn get_chunk_group(self: Vc<Self>, key: ChunkGroupKey) -> Result<ChunkGroup> {
        let index = self.get_index_of(key).await?;
        Ok((*self
            .chunk_groups()
            .get(&index)
            .await?
            .with_context(|| format!("chunk group index {index} is out of range"))?)
        .clone())
    }
}

/// Per-entry chunking heuristics.
#[turbo_tasks::task_input]
#[derive(Debug, Default, Clone, Hash, PartialEq, Eq, Encode, Decode)]
pub struct EntryHeuristics {
    /// Cluster indices this route belongs to.
    pub clusters: Vec<u16>,
    pub high_priority: bool,
}

impl EntryHeuristics {
    /// Heuristics for an entry that is a high-priority route: belongs to no clusters and is marked
    /// as high priority.
    pub fn high_priority() -> Self {
        Self {
            clusters: Vec::new(),
            high_priority: true,
        }
    }
}

/// See [ChunkGroup] for documentation
#[turbo_tasks::task_input]
#[derive(Debug, Clone, Hash, PartialEq, Eq, Encode, Decode)]
pub enum ChunkGroupEntry {
    Entry {
        modules: Vec<ResolvedVc<Box<dyn Module>>>,
        heuristics: EntryHeuristics,
    },
    Async(ResolvedVc<Box<dyn Module>>),
    Isolated(ResolvedVc<Box<dyn Module>>),
    IsolatedMerged {
        parent: Box<ChunkGroupEntry>,
        merge_tag: RcStr,
        entries: Vec<ResolvedVc<Box<dyn Module>>>,
    },
    Shared(ResolvedVc<Box<dyn Module>>),
    SharedMultiple(Vec<ResolvedVc<Box<dyn Module>>>),
    SharedMerged {
        parent: Box<ChunkGroupEntry>,
        merge_tag: RcStr,
        entries: Vec<ResolvedVc<Box<dyn Module>>>,
    },
}
impl ChunkGroupEntry {
    pub fn entries(&self) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + '_ {
        match self {
            Self::Async(e) | Self::Isolated(e) | Self::Shared(e) => {
                Either::Left(std::iter::once(*e))
            }
            Self::Entry {
                modules: entries, ..
            }
            | Self::IsolatedMerged { entries, .. }
            | Self::SharedMultiple(entries)
            | Self::SharedMerged { entries, .. } => Either::Right(entries.iter().copied()),
        }
    }
}

/// A chunk group of a [`ChunkGroupInfo`]: its key, and for a merged chunk group the entries it
/// merges.
#[turbo_tasks::task_input]
#[derive(Debug, Clone, Hash, PartialEq, Eq, Encode, Decode)]
pub struct ChunkGroup {
    key: ChunkGroupKey,
    /// The entries of a merged chunk group, in unspecified order: everything reachable through the
    /// tagged references from its parent. Empty for every other chunk group, whose entries are
    /// part of its key.
    merged_entries: Box<[ResolvedVc<Box<dyn Module>>]>,
}

impl ChunkGroup {
    /// A chunk group that isn't merged. The entries of a merged chunk group only come from the
    /// graph, see [`ChunkGroupInfo::get_chunk_group`].
    #[cfg(test)]
    pub(crate) fn from_key(key: ChunkGroupKey) -> Self {
        debug_assert!(key.merged_parent().is_none());
        Self {
            key,
            merged_entries: Box::default(),
        }
    }

    pub fn key(&self) -> &ChunkGroupKey {
        &self.key
    }

    /// Returns the parent group when this chunk group is a merged group. In that case `entries()`
    /// are in unspecified order.
    pub fn get_merged_parent(&self) -> Option<ChunkGroupId> {
        self.key.merged_parent()
    }

    /// Iterates over the entries of the chunk group. When `get_merged_parent` is Some, the order is
    /// unspecified.
    pub fn entries(&self) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + Clone + '_ {
        match &self.key {
            ChunkGroupKey::Async(e)
            | ChunkGroupKey::Isolated(e)
            | ChunkGroupKey::Shared(e)
            | ChunkGroupKey::Collected(e)
            | ChunkGroupKey::Worker(e) => Either::Left(std::iter::once(*e)),
            ChunkGroupKey::Entry(entries) | ChunkGroupKey::SharedMultiple(entries) => {
                Either::Right(entries.iter().copied())
            }
            ChunkGroupKey::IsolatedMerged { .. } | ChunkGroupKey::SharedMerged { .. } => {
                Either::Right(self.merged_entries.iter().copied())
            }
        }
    }

    pub fn entries_count(&self) -> usize {
        match &self.key {
            ChunkGroupKey::Async(_)
            | ChunkGroupKey::Isolated(_)
            | ChunkGroupKey::Shared(_)
            | ChunkGroupKey::Collected(_)
            | ChunkGroupKey::Worker(_) => 1,
            ChunkGroupKey::Entry(entries) | ChunkGroupKey::SharedMultiple(entries) => entries.len(),
            ChunkGroupKey::IsolatedMerged { .. } | ChunkGroupKey::SharedMerged { .. } => {
                self.merged_entries.len()
            }
        }
    }

    pub async fn debug_str(&self) -> Result<String> {
        let key = self.key.debug_str().await?;
        Ok(if self.key.merged_parent().is_some() {
            format!(
                "{key} with {:?}",
                self.merged_entries
                    .iter()
                    .map(|m| m.ident().to_string())
                    .try_join()
                    .await?
            )
        } else {
            key
        })
    }
}

/// What a chunk group is created for, independent of the graph it is part of. Interned as a
/// [`ChunkGroupId`].
#[turbo_tasks::task_input]
#[derive(Debug, Clone, Hash, PartialEq, Eq, Encode, Decode)]
pub enum ChunkGroupKey {
    /// The entry chunk group of the compilation, e.g. src/index.js for a SPA, or app/foo/page.js
    /// for Next.js.
    Entry(Vec<ResolvedVc<Box<dyn Module>>>),
    /// An async chunk group. Corresponds to an incoming [ChunkingType::Async] reference
    Async(ResolvedVc<Box<dyn Module>>),
    /// An isolated chunk group. Corresponds to an incoming [ChunkingType::Isolated] reference with
    /// `merge_tag: None`
    Isolated(ResolvedVc<Box<dyn Module>>),
    /// A worker chunk group. Corresponds to an incoming [ChunkingType::Worker] reference.
    Worker(ResolvedVc<Box<dyn Module>>),
    /// An isolated chunk group. Corresponds to an incoming [ChunkingType::Isolated] reference with
    /// `merge_tag: Some(_)`.
    ///
    /// A merged group is identified by its parent and merge tag alone. Those two determine the
    /// group; its entries (see [`ChunkGroup::entries`]) are the *result* of merging everything
    /// reachable through the tagged references, not part of its identity.
    IsolatedMerged {
        parent: ChunkGroupId,
        merge_tag: RcStr,
    },
    /// A shared chunk group. Corresponds to an incoming [ChunkingType::Shared] reference with
    /// `merge_tag: None`
    Shared(ResolvedVc<Box<dyn Module>>),
    /// A shared chunk group with multiple entries.
    SharedMultiple(Vec<ResolvedVc<Box<dyn Module>>>),
    /// A shared chunk group. Corresponds to an incoming [ChunkingType::Shared] reference with
    /// `merge_tag: Some(_)`. Identified like [`ChunkGroupKey::IsolatedMerged`].
    SharedMerged {
        parent: ChunkGroupId,
        merge_tag: RcStr,
    },
    /// a module with an incoming collected edge
    Collected(ResolvedVc<Box<dyn Module>>),
}

impl ChunkGroupKey {
    /// The parent of a merged chunk group.
    pub fn merged_parent(&self) -> Option<ChunkGroupId> {
        match self {
            ChunkGroupKey::IsolatedMerged { parent, .. }
            | ChunkGroupKey::SharedMerged { parent, .. } => Some(*parent),
            _ => None,
        }
    }

    /// A stable identity of this chunk group, independent of the module graph it was discovered
    /// in and of the cache: unlike a [`ChunkGroupId`], it contains only module idents and merge
    /// tags. The parent of a merged chunk group is rendered recursively.
    ///
    /// [`crate::chunk::available_chunk_groups::AvailableChunkGroups::hash`] derives output file
    /// names from this (through [`ChunkGroupInfo::chunk_group_ident_hashes`]), so two chunk groups
    /// must render equally exactly when they are the same chunk group. Changing the rendering
    /// renames assets; adding anything graph-local to it is a correctness bug.
    pub async fn ident_str(&self) -> Result<String> {
        Ok(match self {
            ChunkGroupKey::Entry(entries) => format!(
                "Entry({:?})",
                entries
                    .iter()
                    .map(|m| m.ident().to_string())
                    .try_join()
                    .await?
            ),
            ChunkGroupKey::Async(module) => {
                turbofmt!("Async({:?})", module.ident()).await?.to_string()
            }
            ChunkGroupKey::Collected(module) => turbofmt!("Collected({:?})", module.ident())
                .await?
                .to_string(),
            ChunkGroupKey::Isolated(module) => turbofmt!("Isolated({:?})", module.ident())
                .await?
                .to_string(),
            ChunkGroupKey::Worker(module) => {
                turbofmt!("Worker({:?})", module.ident()).await?.to_string()
            }
            ChunkGroupKey::IsolatedMerged { parent, merge_tag } => {
                format!(
                    "IsolatedMerged {{ parent: {}, merge_tag: {:?} }}",
                    Box::pin(parent.key().await?.ident_str()).await?,
                    merge_tag
                )
            }
            ChunkGroupKey::Shared(module) => {
                turbofmt!("Shared({:?})", module.ident()).await?.to_string()
            }
            ChunkGroupKey::SharedMultiple(entries) => format!(
                "SharedMultiple({:?})",
                entries
                    .iter()
                    .map(|m| m.ident().to_string())
                    .try_join()
                    .await?
            ),
            ChunkGroupKey::SharedMerged { parent, merge_tag } => {
                format!(
                    "SharedMerged {{ parent: {}, merge_tag: {:?} }}",
                    Box::pin(parent.key().await?.ident_str()).await?,
                    merge_tag
                )
            }
        })
    }

    /// How this chunk group is shown in debug output.
    ///
    /// Delegates to [`Self::ident_str`], which already renders the chunk group unambiguously.
    /// Debug output is free to diverge from it, but note that `ident_str` must stay stable because
    /// asset idents are derived from it -- change this wrapper rather than `ident_str` itself.
    pub async fn debug_str(&self) -> Result<String> {
        self.ident_str().await
    }
}

/// A chunk group during the traversal of [`compute_chunk_group_info`]. Like a [`ChunkGroupKey`],
/// except that a merged chunk group refers to its parent by index: the traversal is synchronous,
/// and ids are only interned afterwards, parents before their merged chunk groups (see
/// [`intern_chunk_group_keys`]).
#[derive(Debug, Clone, Hash, PartialEq, Eq)]
enum TraversalKey {
    /// A chunk group that isn't merged.
    Plain(ChunkGroupKey),
    IsolatedMerged {
        parent: u32,
        merge_tag: RcStr,
    },
    SharedMerged {
        parent: u32,
        merge_tag: RcStr,
    },
}

impl TraversalKey {
    fn merged_parent(&self) -> Option<u32> {
        match self {
            TraversalKey::IsolatedMerged { parent, .. }
            | TraversalKey::SharedMerged { parent, .. } => Some(*parent),
            TraversalKey::Plain(_) => None,
        }
    }
}

/// Whether `chunk_group` is an isolated merged chunk group with `merge_tag`.
pub(crate) fn is_isolated_merged_chunk_group_with_tag(
    chunk_group: &ChunkGroupKey,
    merge_tag: &RcStr,
) -> bool {
    matches!(
        chunk_group,
        ChunkGroupKey::IsolatedMerged {
            merge_tag: group_merge_tag,
            ..
        } if group_merge_tag == merge_tag
    )
}

/// Returns the chunk groups of the referencing module that an isolated merged chunk group with
/// `merge_tag` is created for, when it references `node` with an isolated reference with
/// `merge_tag`.
///
/// For a self-reference, an isolated merged chunk group with the same tag that already has `node`
/// as an entry is skipped as a parent: the nested merged group would only contain `node` again,
/// and it would create another nested merged group on every visit, so the traversal would never
/// terminate. `ModuleBatches` skips the same references.
fn isolated_merged_chunk_group_parents(
    parents: &Bitset,
    is_self_reference: bool,
    node: ResolvedVc<Box<dyn Module>>,
    merge_tag: &RcStr,
    chunk_groups_map: &FxIndexMap<TraversalKey, FxIndexSet<ResolvedVc<Box<dyn Module>>>>,
) -> Bitset {
    parents
        .iter()
        .filter(|&parent| {
            !is_self_reference
                || !matches!(
                    chunk_groups_map.get_index(parent as usize),
                    Some((
                        TraversalKey::IsolatedMerged {
                            merge_tag: group_merge_tag,
                            ..
                        },
                        entries,
                    )) if group_merge_tag == merge_tag && entries.contains(&node)
                )
        })
        .collect()
}

pub async fn compute_chunk_group_info(
    graph: &ModuleGraph,
    collected_modules: &ReadRef<CollectedModules>,
) -> Result<Vc<ChunkGroupInfo>> {
    let span_outer = tracing::info_span!(
        "compute chunk group info",
        module_count = tracing::field::Empty,
        visit_count = tracing::field::Empty,
        chunk_group_count = tracing::field::Empty
    );

    let span = span_outer.clone();
    async move {
        let mut chunk_groups_map: FxIndexMap<
            TraversalKey,
            FxIndexSet<ResolvedVc<Box<dyn Module>>>,
        > = FxIndexMap::default();

        // For each module, the indices in the bitset store which chunk groups in `chunk_groups_map`
        // that module is part of.
        let mut module_chunk_groups: FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset> =
            FxHashMap::default();
        let mut async_loader_chunk_groups: FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset> =
            FxHashMap::default();

        let module_count = graph
            .graphs
            .iter()
            .map(|g| g.graph.node_count())
            .sum::<usize>();
        span.record("module_count", module_count);

        // use all entries from all graphs
        let entries = graph.all_chunk_group_entries().collect::<Vec<_>>();

        // First, rank every module in reverse postorder (so that a module is visited after the
        // modules importing it), and initialize `module_chunk_groups` with empty bitsets. The ranks
        // from the entries of the graph are shared with other analyses of this graph.
        let module_rank = graph.entry_ranks()?;
        module_chunk_groups.reserve(module_rank.len());
        for module in module_rank.keys() {
            module_chunk_groups.insert(*module, Bitset::new());
        }

        // ----

        fn entry_to_chunk_group_id(
            entry: ChunkGroupEntry,
            chunk_groups_map: &mut FxIndexMap<
                TraversalKey,
                FxIndexSet<ResolvedVc<Box<dyn Module>>>,
            >,
        ) -> TraversalKey {
            match entry {
                ChunkGroupEntry::Entry { modules, .. } => {
                    TraversalKey::Plain(ChunkGroupKey::Entry(modules))
                }
                ChunkGroupEntry::Async(entry) => TraversalKey::Plain(ChunkGroupKey::Async(entry)),
                ChunkGroupEntry::Isolated(entry) => {
                    TraversalKey::Plain(ChunkGroupKey::Isolated(entry))
                }
                ChunkGroupEntry::Shared(entry) => TraversalKey::Plain(ChunkGroupKey::Shared(entry)),
                ChunkGroupEntry::SharedMultiple(entries) => {
                    TraversalKey::Plain(ChunkGroupKey::SharedMultiple(entries))
                }
                ChunkGroupEntry::IsolatedMerged {
                    parent,
                    merge_tag,
                    entries: _,
                } => {
                    let parent = entry_to_chunk_group_id(*parent, chunk_groups_map);
                    let parent_entry = chunk_groups_map.entry(parent);
                    let parent_id = parent_entry.index();
                    parent_entry.or_default();

                    TraversalKey::IsolatedMerged {
                        parent: parent_id as u32,
                        merge_tag,
                    }
                }
                ChunkGroupEntry::SharedMerged {
                    parent,
                    merge_tag,
                    entries: _,
                } => {
                    let parent = entry_to_chunk_group_id(*parent, chunk_groups_map);
                    let parent_entry = chunk_groups_map.entry(parent);
                    let parent_id = parent_entry.index();
                    parent_entry.or_default();

                    TraversalKey::SharedMerged {
                        parent: parent_id as u32,
                        merge_tag,
                    }
                }
            }
        }

        // The chunk groups each entry module starts. A module can be an entry of several chunk
        // groups (e.g. a shared runtime module listed in many entry groups), and it (and every
        // module it imports) has to be part of all of them, so keep every key, in entry order.
        let mut entry_chunk_group_keys: FxHashMap<
            ResolvedVc<Box<dyn Module>>,
            OrderedAutoSet<TraversalKey>,
        > = FxHashMap::default();
        for &chunk_group in &entries {
            let chunk_group_key =
                entry_to_chunk_group_id(chunk_group.clone(), &mut chunk_groups_map);
            for e in chunk_group.entries() {
                entry_chunk_group_keys
                    .entry(e)
                    .or_default()
                    .insert(chunk_group_key.clone());
            }
        }

        // `inherits_from[source]` is the set of chunk groups that inherit heuristics from `source`.
        let mut inherits_from: FxHashMap<u32, Bitset> = FxHashMap::default();

        // The async, shared and web worker references, recorded during the traversal and resolved
        // to chunk groups afterwards, once every module's chunk groups are final. They connect a
        // chunk group to the chunk groups that chunking it continues into.
        let mut async_references: FxHashSet<AsyncReference> = FxHashSet::default();
        let mut shared_references: FxHashSet<SharedReference> = FxHashSet::default();
        let mut web_worker_references: FxHashSet<AsyncReference> = FxHashSet::default();

        let visit_count = graph.traverse_edges_fixed_point_with_priority(
            entries
                .iter()
                .flat_map(|e| e.entries())
                .map(|e| {
                    Ok((
                        e,
                        Reverse(*module_rank.get(&e).context("Module rank not found")?),
                    ))
                })
                .collect::<Result<Vec<_>>>()?,
            &mut module_chunk_groups,
            |parent_info: Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData, _)>,
             node: ResolvedVc<Box<dyn Module>>,
             _,
             module_chunk_groups: &mut FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>|
             -> Result<GraphTraversalAction> {
                enum ChunkGroupInheritance<It: Iterator<Item = TraversalKey>> {
                    Inherit(ResolvedVc<Box<dyn Module>>),
                    ChunkGroup(It),
                }
                // Owns the parents of isolated merged chunk groups, so the iterator below can
                // borrow them while `chunk_groups_map` is updated.
                let isolated_merged_parents: Bitset;
                let chunk_groups = if let Some((parent, ref_data, _)) = parent_info {
                    match &ref_data.chunking_type {
                        ChunkingType::Parallel { .. } => ChunkGroupInheritance::Inherit(parent),
                        ChunkingType::Async => {
                            // The async loader for `node` is emitted in every chunk group that
                            // contains the referencing module, so availability checks for async
                            // loaders can use the same bitmap intersection as regular modules.
                            let parent_groups = module_chunk_groups
                                .get(&parent)
                                .context("Module chunk group not found")?;
                            *async_loader_chunk_groups.entry(node).or_default() |= parent_groups;
                            async_references.insert((parent, node));
                            ChunkGroupInheritance::ChunkGroup(Either::Left(std::iter::once(
                                TraversalKey::Plain(ChunkGroupKey::Async(node)),
                            )))
                        }
                        ChunkingType::Isolated {
                            merge_tag: None, ..
                        } => ChunkGroupInheritance::ChunkGroup(Either::Left(std::iter::once(
                            TraversalKey::Plain(ChunkGroupKey::Isolated(node)),
                        ))),
                        ChunkingType::Worker { ty } => {
                            if *ty == WorkerType::WebWorker {
                                web_worker_references.insert((parent, node));
                            }
                            ChunkGroupInheritance::ChunkGroup(Either::Left(std::iter::once(
                                TraversalKey::Plain(ChunkGroupKey::Worker(node)),
                            )))
                        }
                        ChunkingType::Shared {
                            merge_tag: None, ..
                        } => {
                            shared_references.insert((parent, node, None));
                            ChunkGroupInheritance::ChunkGroup(Either::Left(std::iter::once(
                                TraversalKey::Plain(ChunkGroupKey::Shared(node)),
                            )))
                        }
                        ChunkingType::Isolated {
                            merge_tag: Some(merge_tag),
                            ..
                        } => {
                            isolated_merged_parents = isolated_merged_chunk_group_parents(
                                module_chunk_groups
                                    .get(&parent)
                                    .context("Module chunk group not found")?,
                                parent == node,
                                node,
                                merge_tag,
                                &chunk_groups_map,
                            );
                            let chunk_groups = isolated_merged_parents.iter().map(|parent| {
                                TraversalKey::IsolatedMerged {
                                    parent,
                                    merge_tag: merge_tag.clone(),
                                }
                            });
                            ChunkGroupInheritance::ChunkGroup(Either::Right(Either::Left(
                                chunk_groups,
                            )))
                        }
                        ChunkingType::Shared {
                            merge_tag: Some(merge_tag),
                            ..
                        } => {
                            shared_references.insert((parent, node, Some(merge_tag.clone())));
                            let parents = module_chunk_groups
                                .get(&parent)
                                .context("Module chunk group not found")?;
                            let chunk_groups =
                                parents.iter().map(|parent| TraversalKey::SharedMerged {
                                    parent,
                                    merge_tag: merge_tag.clone(),
                                });
                            ChunkGroupInheritance::ChunkGroup(Either::Right(Either::Right(
                                Either::Right(chunk_groups),
                            )))
                        }
                        ChunkingType::Traced { .. } => {
                            // Traced modules are not placed in chunk groups
                            return Ok(GraphTraversalAction::Skip);
                        }
                        ChunkingType::Emitted {
                            namespace: _,
                            emit_to_all_entries: _,
                        } => {
                            // TODO ideally this would get the chunk group bitset of the parent
                            // ChunkGroupKey::Entry
                            ChunkGroupInheritance::ChunkGroup(Either::Left(std::iter::once(
                                TraversalKey::Plain(ChunkGroupKey::Collected(node)),
                            )))
                        }
                        ChunkingType::Collected { .. } => {
                            // These only exist in the module_batches graph.
                            unreachable!();
                        }
                        ChunkingType::PerEntry => {
                            // A collecting module belongs wherever its importer belongs. The
                            // per-entry behavior is carried by the `chunk_group` argument of
                            // `CollectingModule::as_chunk_item`, not by chunk group membership.
                            // This matches `collect.rs`, which inherits the parent's entry
                            // membership across this edge.
                            ChunkGroupInheritance::Inherit(parent)
                        }
                    }
                } else {
                    ChunkGroupInheritance::ChunkGroup(Either::Right(Either::Right(Either::Left(
                        entry_chunk_group_keys
                            .get(&node)
                            .context("Module chunk group not found")?
                            .iter()
                            .cloned(),
                    ))))
                };

                Ok(match chunk_groups {
                    ChunkGroupInheritance::ChunkGroup(chunk_groups) => {
                        // Start of a new chunk group, don't inherit anything from parent
                        let chunk_group_ids = chunk_groups.map(|chunk_group| {
                            // For merged groups, the parent group id whose heuristics they inherit.
                            let merged_parent = chunk_group.merged_parent();
                            let id = match chunk_groups_map.entry(chunk_group) {
                                Entry::Occupied(mut e) => {
                                    let id = e.index() as u32;
                                    if merged_parent.is_some() {
                                        e.get_mut().insert(node);
                                    }
                                    id
                                }
                                Entry::Vacant(e) => {
                                    let id = e.index() as u32;
                                    let mut set = FxIndexSet::default();
                                    if merged_parent.is_some() {
                                        set.insert(node);
                                    }
                                    e.insert(set);
                                    id
                                }
                            };
                            // Record heuristics-inheritance edges into this chunk group: merged
                            // groups inherit from their specific parent group; all other groups
                            // inherit from every chunk group of the referencing module.
                            if let Some(parent) = merged_parent {
                                inherits_from.entry(parent).or_default().insert(id);
                            } else if let Some((parent_module, _, _)) = parent_info
                                && let Some(parent_groups) = module_chunk_groups.get(&parent_module)
                            {
                                for source in parent_groups.iter() {
                                    inherits_from.entry(source).or_default().insert(id);
                                }
                            }
                            id
                        });

                        let chunk_groups = Bitset::from_iter(chunk_group_ids);

                        // Assign chunk group to the target node (the entry of the chunk group)
                        let bitset = module_chunk_groups
                            .get_mut(&node)
                            .context("Module chunk group not found")?;
                        if bitset.union_with(&chunk_groups) {
                            // Added bits from parent, continue traversal because changed
                            GraphTraversalAction::Continue
                        } else {
                            // Unchanged, no need to forward to children
                            GraphTraversalAction::Skip
                        }
                    }
                    ChunkGroupInheritance::Inherit(parent) => {
                        // Inherit chunk groups from parent, merge parent chunk groups into
                        // current

                        if parent == node {
                            // A self-reference
                            GraphTraversalAction::Skip
                        } else {
                            let [Some(parent_chunk_groups), Some(current_chunk_groups)] =
                                module_chunk_groups.get_disjoint_mut([&parent, &node])
                            else {
                                // All modules are inserted in the previous iteration
                                // Technically unreachable, but could be reached due to eventual
                                // consistency
                                bail!("Module chunk groups not found");
                            };

                            // On the initial visit, `union_with` copies the parent's chunk groups.
                            if current_chunk_groups.union_with(parent_chunk_groups) {
                                // Added bits from parent, continue traversal because changed
                                GraphTraversalAction::Continue
                            } else {
                                // Unchanged, no need to forward to children
                                GraphTraversalAction::Skip
                            }
                        }
                    }
                })
            },
            // Visit modules in reverse postorder (lowest rank first, the traversal visits the
            // highest priority first). This visits a module only after all of the modules
            // importing it (except via cycles), so most modules are visited once, with their final
            // set of chunk groups.
            |successor, _| {
                Ok(Reverse(
                    *module_rank
                        .get(&successor)
                        .context("Module rank not found")?,
                ))
            },
        )?;

        span.record("visit_count", visit_count);
        span.record("chunk_group_count", chunk_groups_map.len());

        let (chunk_group_keys, chunk_group_ids) =
            intern_chunk_group_keys(&chunk_groups_map.keys().collect::<Vec<_>>()).await?;

        static PRINT_CHUNK_GROUP_INFO: LazyLock<bool> =
            LazyLock::new(|| match std::env::var_os("TURBOPACK_PRINT_CHUNK_GROUPS") {
                Some(v) => v == "1",
                None => false,
            });
        if *PRINT_CHUNK_GROUP_INFO {
            use std::{
                collections::{BTreeMap, BTreeSet},
                path::absolute,
            };

            let mut buckets = BTreeMap::default();
            for (module, key) in &module_chunk_groups {
                if !key.is_zero() {
                    buckets
                        .entry(key.iter().collect::<Vec<_>>())
                        .or_insert(BTreeSet::new())
                        .insert(module.ident_string().await?);
                }
            }

            let mut result = vec![];
            result.push("Chunk Groups:".to_string());
            for (i, key) in chunk_group_keys.iter().enumerate() {
                result.push(format!("  {:?}: {}", i, key.debug_str().await?));
            }
            result.push("# Module buckets:".to_string());
            for (key, modules) in buckets.iter() {
                result.push(format!("## {:?}:", key.iter().collect::<Vec<_>>()));
                for module in modules {
                    result.push(format!("  {module}"));
                }
                result.push("".to_string());
            }
            let f = absolute(format!("chunk_group_info_{}.log", visit_count))?;
            println!("Wrote Chunk Group Info to {}", f.display());
            std::fs::write(f, result.join("\n"))?;
        }

        // Resolve per-chunk-group chunking heuristics. Entry
        // chunk groups carry their route's clusters / priority-route flag; other chunk groups
        // inherit the union of clusters (and OR of the flag) from their referencing chunk groups.
        let mut clusters: Vec<Bitset> = vec![Bitset::new(); chunk_groups_map.len()];
        let mut priority_routes = Bitset::new();

        let mut worklist: Vec<usize> = Vec::new();

        for chunk_group in &entries {
            let ChunkGroupEntry::Entry {
                modules,
                heuristics,
            } = chunk_group
            else {
                continue;
            };
            if heuristics.clusters.is_empty() && !heuristics.high_priority {
                continue;
            }
            if let Some(index) = chunk_groups_map
                .get_index_of(&TraversalKey::Plain(ChunkGroupKey::Entry(modules.clone())))
            {
                if clusters[index].is_zero() && !priority_routes.contains(index as u32) {
                    worklist.push(index);
                }
                clusters[index].extend(heuristics.clusters.iter().map(|&c| c as u32));
                if heuristics.high_priority {
                    priority_routes.insert(index as u32);
                }
            }
        }

        while let Some(source) = worklist.pop() {
            let source_priority_route = priority_routes.contains(source as u32);
            let Some(targets) = inherits_from.get(&(source as u32)) else {
                continue;
            };
            for target in targets.iter() {
                let target = target as usize;
                if target == source {
                    continue;
                }
                let [source_clusters, target_clusters] =
                    clusters.get_disjoint_mut([source, target]).unwrap();
                let clusters_changed = target_clusters.union_with(source_clusters);
                let changed = (source_priority_route && priority_routes.insert(target as u32))
                    || clusters_changed;
                if changed {
                    worklist.push(target);
                }
            }
        }

        let async_loader_relevant_chunk_groups = compute_async_loader_relevant_chunk_groups(
            &chunk_groups_map,
            &module_chunk_groups,
            &async_loader_chunk_groups,
            &async_references,
            &shared_references,
            &web_worker_references,
            collected_modules,
        )?;

        let chunk_group_clusters: Vec<Vec<u16>> = clusters
            .into_iter()
            .map(|bm| bm.iter().map(|id| id as u16).collect())
            .collect();
        let chunk_group_priority_routes = priority_routes;

        Ok(ChunkGroupInfo {
            module_chunk_groups: ResolvedVc::cell(module_chunk_groups),
            async_loader_chunk_groups: ResolvedVc::cell(async_loader_chunk_groups),
            async_loader_relevant_chunk_groups: ResolvedVc::cell(
                async_loader_relevant_chunk_groups,
            ),
            chunk_group_id_to_index: ResolvedVc::cell(
                chunk_group_id_to_index(&chunk_group_ids).await?,
            ),
            chunk_group_ids_in_graph: ResolvedVc::cell(chunk_group_ids.iter().copied().collect()),
            chunk_group_ids: ResolvedVc::cell(chunk_group_ids),
            chunking_heuristics: ChunkingHeuristicsInfo {
                clusters: chunk_group_clusters,
                priority_routes: chunk_group_priority_routes,
            }
            .resolved_cell(),
            chunk_groups: ResolvedVc::cell(
                chunk_group_keys
                    .iter()
                    .zip(chunk_groups_map.into_values())
                    .map(|(key, merged_entries)| ChunkGroup {
                        key: key.clone(),
                        merged_entries: merged_entries.into_iter().collect(),
                    })
                    .collect(),
            ),
            chunk_group_keys: chunk_group_keys.into_iter().collect(),
        }
        .cell())
    }
    .instrument(span_outer)
    .await
}

/// Interns the keys of the chunk groups found by the traversal, given in index order. Returns the
/// [`ChunkGroupKey`] and the [`ChunkGroupId`] of each, in the same order.
///
/// A merged chunk group's key contains the id of its parent, so it is interned after the parent.
/// Each round interns every chunk group whose parent is interned, concurrently.
async fn intern_chunk_group_keys(
    traversal_keys: &[&TraversalKey],
) -> Result<(Vec<ChunkGroupKey>, Vec<ChunkGroupId>)> {
    let count = traversal_keys.len();
    let mut keys: Vec<Option<ChunkGroupKey>> = (0..count).map(|_| None).collect();
    let mut ids: Vec<Option<ChunkGroupId>> = vec![None; count];
    let mut remaining = count;
    while remaining > 0 {
        let parent_id = |parent: u32| ids.get(parent as usize).copied().flatten();
        let ready = traversal_keys
            .iter()
            .enumerate()
            .filter(|&(index, _)| ids[index].is_none())
            .filter_map(|(index, traversal_key)| {
                let key = match traversal_key {
                    TraversalKey::Plain(key) => key.clone(),
                    TraversalKey::IsolatedMerged { parent, merge_tag } => {
                        ChunkGroupKey::IsolatedMerged {
                            parent: parent_id(*parent)?,
                            merge_tag: merge_tag.clone(),
                        }
                    }
                    TraversalKey::SharedMerged { parent, merge_tag } => {
                        ChunkGroupKey::SharedMerged {
                            parent: parent_id(*parent)?,
                            merge_tag: merge_tag.clone(),
                        }
                    }
                };
                Some((index, key))
            })
            .collect::<Vec<_>>();
        if ready.is_empty() {
            bail!("the parent of a merged chunk group is unknown or merged in a cycle");
        }
        let interned = ready
            .into_iter()
            .map(async |(index, key)| Ok((index, ChunkGroupId::new(key.clone()).await?, key)))
            .try_join()
            .await?;
        remaining -= interned.len();
        for (index, id, key) in interned {
            ids[index] = Some(id);
            keys[index] = Some(key);
        }
    }
    Ok((
        keys.into_iter().flatten().collect(),
        ids.into_iter().flatten().collect(),
    ))
}

/// Maps each of `ids` to its index. Errors when two chunk groups have the same id.
async fn chunk_group_id_to_index(ids: &[ChunkGroupId]) -> Result<FxHashMap<ChunkGroupId, u32>> {
    let mut map = FxHashMap::with_capacity_and_hasher(ids.len(), Default::default());
    for (index, &id) in ids.iter().enumerate() {
        if map.insert(id, index as u32).is_some() {
            bail!(
                "two chunk groups have the same key: {}",
                id.debug_str().await?
            );
        }
    }
    Ok(map)
}

/// An async reference: `(referencing module, referenced module)`.
type AsyncReference = (ResolvedVc<Box<dyn Module>>, ResolvedVc<Box<dyn Module>>);

/// A shared reference: `(referencing module, referenced module, merge tag)`.
type SharedReference = (
    ResolvedVc<Box<dyn Module>>,
    ResolvedVc<Box<dyn Module>>,
    Option<RcStr>,
);

/// Computes [`AsyncLoaderRelevantChunkGroups`] for every async chunk group whose chunking is fully
/// known (see the opaque chunk groups below; the others get no entry and keep their availability).
///
/// Chunking a chunk group `g` traverses the modules reachable from its entries through parallel,
/// shared and collected references, and checks each module's chunk groups (and each async loader's
/// chunk groups) against the available chunk groups. So `g` is affected by an available chunk group
/// only if it is a member of something the traversal visits. Every visited module is a member of a
/// chunk group in the closure of `g` over the chunk group graph built here:
///
/// - `p -> Shared(x)` (or `SharedMerged { parent: p, .. }`) for a shared reference to `x` from a
///   module in `p`,
/// - `p -> Collected(t)` for a collected module `t` of a collecting module in `p`,
/// - `p -> Async(m)` for an async reference to `m` from a module in `p`. Nested async chunk groups
///   are chunked with the availability of their parent, so what they observe is observed by the
///   parent as well.
/// - `p -> Worker(w)` for a dedicated web worker reference to `w` from a module in `p`. Inside a
///   web worker, the worker's chunk group is chunked with the availability of `p` (see
///   `make_chunk_group`), so what it observes is observed by `p` as well. Otherwise an async chunk
///   group shared by two workers could get one canonical availability, and a nested worker created
///   in it would omit modules that only one of the workers has loaded. SharedWorkers and Node.js
///   worker threads always start with root availability, so they observe nothing of `p`.
///
/// The observed sets of `g` are then the chunk groups of every module that is a member of a chunk
/// group in the closure, plus the chunk groups of every async loader created in it. Extra sets are
/// safe (they only make the canonical availability more specific); missing one would change the
/// chunking, so this follows the edges the chunking traverses.
///
/// Cycles (e.g. two modules that import each other dynamically) are handled by computing the
/// closure per strongly connected component. Equal sets are interned, so the closure works on set
/// ids.
///
/// The async chunk group of an [`ActivatableModule`] is a boundary. Its references can appear
/// later, and names derived from the availability of its async loader must not change when they
/// do. So the closure doesn't continue through it: only its own modules are observed, not the
/// async loaders created in it or what it references. It gets no entry (its loader keeps the given
/// availability), and every async chunk group whose closure reaches it uses the subset filter and
/// keeps the entry group (see [`AsyncLoaderRelevantChunkGroups::reaches_activatable`]).
/// Activation can still add chunk groups behind the boundary to the chunk groups of modules above
/// it, but those are never available above it, so the subset-filtered availabilities there don't
/// change.
fn compute_async_loader_relevant_chunk_groups<'a>(
    chunk_groups_map: &FxIndexMap<TraversalKey, FxIndexSet<ResolvedVc<Box<dyn Module>>>>,
    module_chunk_groups: &'a FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>,
    async_loader_chunk_groups: &'a FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>,
    async_references: &FxHashSet<AsyncReference>,
    shared_references: &FxHashSet<SharedReference>,
    web_worker_references: &FxHashSet<AsyncReference>,
    collected_modules: &ReadRef<CollectedModules>,
) -> Result<FxHashMap<ResolvedVc<Box<dyn Module>>, AsyncLoaderRelevantChunkGroups>> {
    let _span = tracing::info_span!("compute async loader relevant chunk groups").entered();

    let index_of = |key: &TraversalKey| chunk_groups_map.get_index_of(key).map(|i| i as u32);
    let groups_of = |module: &ResolvedVc<Box<dyn Module>>| -> Result<&Bitset> {
        module_chunk_groups
            .get(module)
            .context("Module chunk group not found")
    };

    // Distinct observed sets, by id.
    let mut observed_sets: Vec<&Bitset> = Vec::new();
    let mut observed_ids: FxHashMap<&Bitset, u32> = FxHashMap::default();
    let mut intern = |set: &'a Bitset| -> u32 {
        *observed_ids.entry(set).or_insert_with(|| {
            observed_sets.push(set);
            (observed_sets.len() - 1) as u32
        })
    };

    // The async chunk groups of activatable modules. The closure stops at them: they get no
    // outgoing edges and no loader sets.
    let activatable = chunk_groups_map
        .keys()
        .enumerate()
        .filter_map(|(index, key)| match key {
            TraversalKey::Plain(ChunkGroupKey::Async(module))
                if ResolvedVc::try_downcast::<Box<dyn ActivatableModule>>(*module).is_some() =>
            {
                Some(index as u32)
            }
            _ => None,
        })
        .collect::<Bitset>();
    // The chunk groups of a module that the closure continues from.
    let outside_activatable = {
        let activatable = &activatable;
        move |groups: &'a Bitset| {
            groups
                .iter()
                .filter(move |group| !activatable.contains(*group))
        }
    };

    // The chunk group graph, the ids of the chunk group sets of async loaders created while
    // chunking a chunk group, and the chunk groups that contain a collecting module.
    let mut graph = DiGraphMap::<u32, ()>::new();
    let mut loader_sets: FxHashMap<u32, Bitset> = FxHashMap::default();
    let mut has_collecting_module = Bitset::new();

    for (parent, child) in async_references {
        let target = index_of(&TraversalKey::Plain(ChunkGroupKey::Async(*child)))
            .context("Async chunk group not found for async reference")?;
        let loader_set = intern(
            async_loader_chunk_groups
                .get(child)
                .context("Async loader chunk groups not found for async reference")?,
        );
        for group in outside_activatable(groups_of(parent)?) {
            graph.add_edge(group, target, ());
            loader_sets.entry(group).or_default().insert(loader_set);
        }
    }

    for (parent, child, merge_tag) in shared_references {
        for group in outside_activatable(groups_of(parent)?) {
            let key = match merge_tag {
                None => TraversalKey::Plain(ChunkGroupKey::Shared(*child)),
                Some(merge_tag) => TraversalKey::SharedMerged {
                    parent: group,
                    merge_tag: merge_tag.clone(),
                },
            };
            let target = index_of(&key).context("Shared chunk group not found")?;
            graph.add_edge(group, target, ());
        }
    }

    for (parent, child) in web_worker_references {
        let target = index_of(&TraversalKey::Plain(ChunkGroupKey::Worker(*child)))
            .context("Worker chunk group not found for web worker reference")?;
        for group in outside_activatable(groups_of(parent)?) {
            graph.add_edge(group, target, ());
        }
    }

    // A collecting module reads the entry group, even when nothing is collected into it.
    for (module, groups) in module_chunk_groups {
        if ResolvedVc::try_downcast::<Box<dyn CollectingModule>>(*module).is_some() {
            has_collecting_module |= groups;
        }
    }

    // Every collected module is the entry of a `Collected` chunk group (see the
    // `ChunkingType::Emitted` handling in `compute_chunk_group_info`). Chunking continues into it
    // through the collected reference of the collecting module. Both passes follow the same
    // references, so a collected module without a `Collected` chunk group isn't expected. If there
    // is one anyway, its chunking is unknown: its collecting chunk groups are opaque, and async
    // loaders whose closure contains them keep their availability as is.
    let mut opaque = Bitset::new();
    for (collecting_module, per_entry) in collected_modules.iter() {
        let Some(collecting_groups) = module_chunk_groups.get(collecting_module) else {
            continue;
        };
        let collecting_groups = outside_activatable(collecting_groups).collect::<Bitset>();
        for (_, references) in per_entry {
            for (_, collected_module) in references {
                match index_of(&TraversalKey::Plain(ChunkGroupKey::Collected(
                    *collected_module,
                ))) {
                    Some(target) => {
                        for group in collecting_groups.iter() {
                            graph.add_edge(group, target, ());
                        }
                    }
                    None => opaque |= &collecting_groups,
                }
            }
        }
    }

    // The async chunk groups, and every chunk group reachable from them.
    let async_chunk_groups = chunk_groups_map
        .keys()
        .enumerate()
        .filter_map(|(index, key)| match key {
            TraversalKey::Plain(ChunkGroupKey::Async(module)) => Some((index as u32, *module)),
            _ => None,
        })
        .collect::<Vec<_>>();
    for (index, _) in &async_chunk_groups {
        graph.add_node(*index);
    }
    let mut reachable = Bitset::new();
    let mut stack = async_chunk_groups
        .iter()
        .map(|(index, _)| *index)
        .collect::<Vec<_>>();
    while let Some(group) = stack.pop() {
        if reachable.insert(group) {
            stack.extend(
                graph
                    .neighbors(group)
                    .filter(|successor| !reachable.contains(*successor)),
            );
        }
    }

    // For each reachable chunk group, the ids of the chunk group sets of its modules. Modules
    // reachable through the same references usually have equal chunk groups, so each distinct set
    // is only processed once.
    let mut direct_sets: FxHashMap<u32, Bitset> = FxHashMap::default();
    let mut seen: FxHashSet<&Bitset> = FxHashSet::default();
    for groups in module_chunk_groups.values() {
        if groups.is_disjoint(&reachable) || !seen.insert(groups) {
            continue;
        }
        let set = intern(groups);
        for group in groups.iter().filter(|group| reachable.contains(*group)) {
            direct_sets.entry(group).or_default().insert(set);
        }
    }

    // Close over the chunk group graph, one strongly connected component at a time. `tarjan_scc`
    // returns the components in reverse topological order, so the successors of a component are
    // done before it. A component is either entirely reachable from an async chunk group or not
    // at all, and the unreachable ones are skipped.
    let components = tarjan_scc(&graph);
    let mut component_of: FxHashMap<u32, usize> = FxHashMap::default();
    // Per component: the ids of its observed sets, whether it reaches a collecting module, whether
    // it is opaque, and whether it reaches an activatable chunk group.
    let mut closure: Vec<(Bitset, bool, bool, bool)> = Vec::with_capacity(components.len());
    for (index, component) in components.iter().enumerate() {
        if !reachable.contains(component[0]) {
            closure.push(Default::default());
            continue;
        }
        for group in component {
            component_of.insert(*group, index);
        }
        let mut sets = Bitset::new();
        let mut collecting = false;
        let mut is_opaque = false;
        let mut reaches = false;
        for group in component {
            for group_sets in [direct_sets.get(group), loader_sets.get(group)]
                .into_iter()
                .flatten()
            {
                sets |= group_sets;
            }
            collecting |= has_collecting_module.contains(*group);
            is_opaque |= opaque.contains(*group);
            reaches |= activatable.contains(*group);
            for successor in graph.neighbors(*group) {
                let successor = component_of[&successor];
                if successor != index {
                    let (successor_sets, successor_collecting, successor_opaque, successor_reaches) =
                        &closure[successor];
                    sets |= successor_sets;
                    collecting |= successor_collecting;
                    is_opaque |= successor_opaque;
                    reaches |= successor_reaches;
                }
            }
        }
        closure.push((sets, collecting, is_opaque, reaches));
    }

    Ok(async_chunk_groups
        .into_iter()
        .filter_map(|(index, module)| {
            let (sets, reaches_collecting_module, is_opaque, reaches_activatable) =
                &closure[component_of[&index]];
            if *is_opaque || activatable.contains(index) {
                return None;
            }
            let mut observed_chunk_groups = sets
                .iter()
                .map(|set| observed_sets[set as usize].clone())
                .collect::<Vec<_>>();
            // Interned ids follow hash map order. Sort by content, so that an entry only changes
            // when its sets do.
            observed_chunk_groups.sort_by(|a, b| a.iter().cmp(b.iter()));
            let mut chunk_groups = Bitset::new();
            for set in &observed_chunk_groups {
                chunk_groups |= set;
            }
            Some((
                module,
                AsyncLoaderRelevantChunkGroups {
                    observed_chunk_groups,
                    chunk_groups,
                    reaches_collecting_module: *reaches_collecting_module,
                    reaches_activatable: *reaches_activatable,
                },
            ))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use turbo_bitset::Bitset;

    use super::AsyncLoaderRelevantChunkGroups;

    /// All subsets of `0..n`, as bitsets.
    fn subsets(n: u32) -> Vec<Bitset> {
        (0..1u32 << n)
            .map(|mask| (0..n).filter(|i| mask & (1 << i) != 0).collect())
            .collect()
    }

    fn hits(observed: &[Bitset], available: &Bitset) -> Vec<bool> {
        observed
            .iter()
            .map(|set| !set.is_disjoint(available))
            .collect()
    }

    fn union(a: &Bitset, b: &Bitset) -> Bitset {
        let mut result = a.clone();
        result |= b;
        result
    }

    /// Exhaustive over a small universe of 4 chunk groups: for every family of up to 3 observed
    /// sets and every availability, the canonical availability answers every observed test the
    /// same way, is a fixed point, and only depends on the answers. Adding chunk groups (as
    /// chunking nested chunk groups does) keeps the answers equal as well. With
    /// `reaches_activatable`, the result answers the same way and is a subset.
    #[test]
    fn canonicalize_preserves_observed_tests() {
        let all = subsets(4);
        let non_empty = &all[1..];
        for (i, a) in non_empty.iter().enumerate() {
            for (j, b) in non_empty.iter().enumerate().skip(i) {
                for c in non_empty.iter().skip(j) {
                    let mut observed = vec![a.clone(), b.clone(), c.clone()];
                    observed.dedup();
                    let mut chunk_groups = Bitset::new();
                    for set in &observed {
                        chunk_groups |= set;
                    }
                    let relevant = AsyncLoaderRelevantChunkGroups {
                        observed_chunk_groups: observed,
                        chunk_groups,
                        reaches_collecting_module: false,
                        reaches_activatable: false,
                    };
                    let observed = &relevant.observed_chunk_groups;
                    let subset_only = AsyncLoaderRelevantChunkGroups {
                        reaches_activatable: true,
                        ..relevant.clone()
                    };
                    let mut by_hits = rustc_hash::FxHashMap::default();
                    for available in &all {
                        // Reaching an activatable chunk group only removes chunk groups.
                        let subset = subset_only.canonicalize(available);
                        assert!(subset.is_subset(available));
                        assert_eq!(hits(observed, available), hits(observed, &subset));

                        let canonical = relevant.canonicalize(available);
                        assert_eq!(hits(observed, available), hits(observed, &canonical));
                        assert_eq!(relevant.canonicalize(&canonical), canonical);
                        let previous = by_hits
                            .entry(hits(observed, available))
                            .or_insert_with(|| canonical.clone());
                        assert_eq!(*previous, canonical);
                        for extra in &all {
                            assert_eq!(
                                hits(observed, &union(available, extra)),
                                hits(observed, &union(&canonical, extra))
                            );
                        }
                    }
                }
            }
        }
    }
}
