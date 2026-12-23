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
    CellId, FxIndexMap, FxIndexSet, NonLocalValue, OrderedAutoMap, OrderedAutoSet, RawVc, ReadRef,
    ResolvedVc, TaskId, TaskInput, TryJoinIterExt, ValueToString, Vc, VcValueType,
    debug::ValueDebugFormat, turbofmt,
};
use turbo_tasks_hash::Xxh3Hash64Hasher;

use crate::{
    chunk::{ChunkingType, worker_type::WorkerType},
    emit_collect::CollectingModule,
    module::{ActivatableModule, Module},
    module_graph::{GraphTraversalAction, ModuleGraph, RefData, collect::CollectedModules},
};

/// The chunk groups of each module, as an interned [`ChunkGroupSetId`]. A keyed cell: read one
/// module with [`Vc::get`] to depend only on that module.
///
/// Holding interned sets rather than index bitsets keeps an entry unchanged when the chunk groups
/// are merely renumbered (a chunk group is added or removed earlier in the order), so readers of
/// that entry aren't invalidated.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ModuleToChunkGroups(FxHashMap<ResolvedVc<Box<dyn Module>>, ChunkGroupSetId>);

/// The members of every [`ChunkGroupSetId`] of a [`ChunkGroupInfo`], see
/// [`ChunkGroupInfo::chunk_group_sets`].
#[turbo_tasks::value(transparent)]
pub struct ChunkGroupSets(FxHashMap<ChunkGroupSetId, Box<[ChunkGroupId]>>);

/// A multiset of modules and async loaders, identified by the wrapping sum of their ident hashes
/// (see [`module_ident_hash`] and [`async_loader_ident_hash`]) and their count.
///
/// Being a sum, it is the same however the multiset is split up: modules that move between
/// chunk group sets still sum to the same value.
#[derive(
    Debug,
    Default,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Hash,
    ValueDebugFormat,
    NonLocalValue,
    Encode,
    Decode,
)]
pub struct IdentHashSum {
    /// A wrapping sum of hashes, so it uses all of its bits.
    #[bincode(fixint)]
    pub sum: u64,
    /// A small count, which is shorter as a varint.
    pub count: u64,
}

impl IdentHashSum {
    pub fn add_hash(&mut self, hash: u64) {
        self.sum = self.sum.wrapping_add(hash);
        self.count += 1;
    }

    pub fn add(&mut self, other: IdentHashSum) {
        self.sum = self.sum.wrapping_add(other.sum);
        self.count += other.count;
    }

    /// A hash of the multiset.
    pub fn finish(&self) -> u64 {
        let mut hasher = Xxh3Hash64Hasher::new();
        hasher.write_value(self.count);
        hasher.write_value(self.sum);
        hasher.finish()
    }
}

/// The modules and async loaders whose chunk groups are the same set, see
/// [`ChunkGroupInfo::ident_hashes_by_chunk_groups`].
#[derive(Debug, Clone, PartialEq, Eq, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub struct IdentsInChunkGroups {
    pub chunk_groups: ChunkGroupSetId,
    pub idents: IdentHashSum,
}

/// Sorted by [`IdentsInChunkGroups::chunk_groups`].
#[turbo_tasks::value(transparent)]
pub struct IdentHashesByChunkGroups(Vec<IdentsInChunkGroups>);

/// The modules and async loaders of the chunk group set `chunk_groups`, from the
/// [`IdentHashesByChunkGroups`] `hashes`.
fn idents_in_chunk_groups(
    hashes: &[IdentsInChunkGroups],
    chunk_groups: ChunkGroupSetId,
) -> Option<IdentHashSum> {
    hashes
        .binary_search_by_key(&chunk_groups, |idents| idents.chunk_groups)
        .ok()
        .map(|index| hashes[index].idents)
}

/// The id of the single-cell task that interns a value. Unlike a bare [`TaskId`], it reports the
/// task's transience as a task input: a value interned from a transient value (e.g. the key of a
/// chunk group of a transient module) is transient, and so must be every task that takes its id as
/// an input.
///
/// 4 bytes instead of the 8 of a [`ResolvedVc`]. This relies on the interned value being the only
/// cell of its task, which [`InterningTaskId::of`] checks.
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

impl InterningTaskId {
    /// The cell an interning task stores its `T` in.
    fn cell_id<T: VcValueType>() -> CellId {
        CellId::new(<T as VcValueType>::get_value_type_id(), 0)
    }

    /// The id of the task that `interned`, the output of an interning task, comes from.
    async fn of<T: VcValueType>(interned: Vc<T>) -> Result<Self> {
        let interned = interned.to_resolved().await?;
        match Vc::into_raw(*interned).as_task_cell() {
            Some((task, cell)) if cell == Self::cell_id::<T>() => Ok(Self(task)),
            _ => bail!("an interned value must be the only cell of its task, got {interned:?}"),
        }
    }

    /// The interned value.
    fn vc<T: VcValueType>(self) -> Result<ResolvedVc<T>> {
        ResolvedVc::try_from(RawVc::task_cell(self.0, Self::cell_id::<T>()))
    }
}

/// The identity of a chunk group: its interned [`ChunkGroupKey`].
///
/// Chunk group indices shift whenever a chunk group is added or removed earlier in the order; a
/// key doesn't, so everything that names chunk groups outside of [`compute_chunk_group_info`] uses
/// ids. [`ChunkGroupId::new`] interns a key through the `intern_chunk_group_key` task, which is
/// determined by the key, so two chunk groups have the same id exactly when they have the same key.
/// Unlike a hash, ids can't collide, and interning a key needs no [`ChunkGroupInfo`].
///
/// Ids (and their ordering, by task id) are only stable within one cache, so nothing observable
/// may depend on them. Output names identify availability by the modules it makes available
/// instead, see [`crate::chunk::available_chunk_groups::AvailableChunkGroups::async_loader_hash`].
#[turbo_tasks::task_input]
#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, PartialOrd, Ord, Encode, Decode)]
pub struct ChunkGroupId(InterningTaskId);

impl ChunkGroupId {
    /// The id of the chunk group `key`, whether or not a graph contains it.
    pub async fn new(key: ChunkGroupKey) -> Result<Self> {
        Ok(Self(
            InterningTaskId::of(intern_chunk_group_key(key)).await?,
        ))
    }

    /// The key of the chunk group.
    pub async fn key(self) -> Result<ReadRef<InternedChunkGroupKey>> {
        self.0.vc::<InternedChunkGroupKey>()?.await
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

/// A set of chunk groups, interned like a [`ChunkGroupId`].
///
/// Equal sets have the same id, so a set id can stand in for its members wherever only equality
/// matters: as a task input, for grouping modules with equal chunk groups, or as the value of a
/// keyed entry. Unlike an index [`Bitset`], it doesn't change when the chunk groups are
/// renumbered.
///
/// [`ChunkGroupSetId::ids`] reads the members. The interning task never changes, so reading it
/// doesn't make the reader depend on any graph.
#[turbo_tasks::task_input]
#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, PartialOrd, Ord, Encode, Decode)]
pub struct ChunkGroupSetId(InterningTaskId);

impl ChunkGroupSetId {
    /// Interns the set of `ids`, in any order and with duplicates.
    pub async fn new(mut ids: Vec<ChunkGroupId>) -> Result<Self> {
        sort_chunk_group_ids(&mut ids);
        Ok(Self(
            InterningTaskId::of(intern_chunk_group_set(ids.into_boxed_slice())).await?,
        ))
    }

    /// The cell holding the members.
    pub fn vc(self) -> Result<ResolvedVc<InternedChunkGroupSet>> {
        self.0.vc::<InternedChunkGroupSet>()
    }

    /// The members, sorted by [`sort_chunk_group_ids`].
    pub async fn ids(self) -> Result<ReadRef<InternedChunkGroupSet>> {
        self.vc()?.await
    }
}

/// The members of a [`ChunkGroupSetId`], sorted by [`sort_chunk_group_ids`]. Only created by
/// [`intern_chunk_group_set`].
#[turbo_tasks::value(transparent)]
pub struct InternedChunkGroupSet(Box<[ChunkGroupId]>);

/// Interns `ids`, which must be sorted and deduplicated: the task (and so its id) is determined by
/// the set.
#[turbo_tasks::function]
fn intern_chunk_group_set(ids: Box<[ChunkGroupId]>) -> Vc<InternedChunkGroupSet> {
    Vc::cell(ids)
}

/// The [`ChunkGroupId`]s of the chunk groups of a module graph. See
/// [`ChunkGroupInfo::chunk_group_ids_in_graph`].
///
/// Unlike [`ChunkGroupsById`], an entry carries no value, so a keyed read of an id is only
/// invalidated when that chunk group is added to or removed from the graph, not when its entries
/// change.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ChunkGroupIdsInGraph(FxHashSet<ChunkGroupId>);

/// Sorts and deduplicates chunk group identities, so equal sets compare equal. The order (by task
/// id) is only meaningful within one cache.
pub fn sort_chunk_group_ids(idents: &mut Vec<ChunkGroupId>) {
    idents.sort_unstable();
    idents.dedup();
}

/// Whether the sorted (see [`sort_chunk_group_ids`]) sets `a` and `b` have no member in common.
pub fn is_disjoint_sorted(a: &[ChunkGroupId], b: &[ChunkGroupId]) -> bool {
    let (mut a, mut b) = (a.iter().peekable(), b.iter().peekable());
    while let (Some(x), Some(y)) = (a.peek(), b.peek()) {
        match x.cmp(y) {
            std::cmp::Ordering::Less => {
                a.next();
            }
            std::cmp::Ordering::Greater => {
                b.next();
            }
            std::cmp::Ordering::Equal => return false,
        }
    }
    true
}

/// The hash of the ident (rendered with `ident().to_string()`) of a module.
pub fn module_ident_hash(ident: &str) -> u64 {
    let mut hasher = Xxh3Hash64Hasher::new();
    hasher.write_value(ident);
    hasher.finish()
}

/// The hash of the async loader of the module whose ident is `ident`. Distinct from
/// [`module_ident_hash`] of the same module: the module and its loader can be in different chunk
/// groups.
pub fn async_loader_ident_hash(ident: &str) -> u64 {
    let mut hasher = Xxh3Hash64Hasher::new();
    hasher.write_value("async loader");
    hasher.write_value(ident);
    hasher.finish()
}

/// A list of chunk groups.
#[turbo_tasks::value(transparent)]
pub struct ChunkGroupIds(Vec<ChunkGroupId>);

#[turbo_tasks::value(transparent)]
pub struct OptionChunkGroupId(Option<ChunkGroupId>);

/// The parts of an [`crate::chunk::availability_info::AvailabilityInfo`] that chunking an async
/// chunk group can observe, including everything that is chunked from it (nested async chunk
/// groups).
///
/// Chunking only asks whether one of [`Self::observed_chunk_groups`] intersects the available
/// chunk groups. Two availabilities that give the same answers for all of them produce the same
/// chunks. Async loaders use this to avoid being keyed by availability they never look at, which
/// would make them unique per parent chunk group.
#[derive(Debug, Clone, PartialEq, Eq, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub struct AsyncLoaderRelevantChunkGroups {
    /// The distinct chunk group sets the chunking tests against the available chunk groups: the
    /// chunk groups of every module it visits and of every async loader it creates. Sorted by id,
    /// so the value only changes when the sets do.
    pub observed_chunk_groups: Box<[ChunkGroupSetId]>,
    /// The union of [`Self::observed_chunk_groups`].
    pub chunk_groups: ChunkGroupSetId,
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

    /// A replacement for the available chunk groups `available` (sorted by
    /// [`sort_chunk_group_ids`]) that answers every observed test the same way. See
    /// `canonicalize_available`.
    pub async fn canonicalize(&self, available: &[ChunkGroupId]) -> Result<Vec<ChunkGroupId>> {
        let chunk_groups = self.chunk_groups.ids().await?;
        if self.reaches_activatable {
            return Ok(canonicalize_available(&[], &chunk_groups, true, available));
        }
        let observed = self
            .observed_chunk_groups
            .iter()
            .map(|set| set.ids())
            .try_join()
            .await?;
        Ok(canonicalize_available(
            &observed.iter().map(|set| &***set).collect::<Vec<_>>(),
            &chunk_groups,
            false,
            available,
        ))
    }

    /// Identifies what the available chunk groups `available` (sorted by
    /// [`sort_chunk_group_ids`]) make available to this chunking: the modules and async loaders
    /// of the observed sets that `available` hits, see `sum_available_observed`. `None` when the
    /// chunking reaches an activatable chunk group, which tests sets that aren't observed.
    ///
    /// `hashes` are the [`ChunkGroupInfo::ident_hashes_by_chunk_groups`] of the same graph.
    pub async fn available_idents(
        &self,
        available: &[ChunkGroupId],
        hashes: &[IdentsInChunkGroups],
    ) -> Result<Option<IdentHashSum>> {
        if self.reaches_activatable {
            return Ok(None);
        }
        let observed = self
            .observed_chunk_groups
            .iter()
            .map(async |&set| {
                let idents = idents_in_chunk_groups(hashes, set)
                    .context("an observed chunk group set is not part of the module graph")?;
                Ok((set.ids().await?, idents))
            })
            .try_join()
            .await?;
        Ok(Some(sum_available_observed(
            &observed
                .iter()
                .map(|(set, idents)| (&***set, *idents))
                .collect::<Vec<_>>(),
            available,
        )))
    }
}

/// See [`AsyncLoaderRelevantChunkGroups::available_idents`]. All sets are sorted, and each
/// observed set comes with the modules and async loaders whose chunk groups are exactly that set.
///
/// Chunking only tests whether the observed sets intersect the available chunk groups, so the
/// result identifies the chunks: every module and async loader belongs to exactly one set, so
/// different answers make different modules or loaders available. It's the same for `available`
/// and for [`canonicalize_available`] of it, which hits the same sets.
///
/// Unlike the available chunk groups themselves, it doesn't change when an unrelated chunk group
/// (e.g. a new route) joins a hit set: the modules of that set move to a superset, which is hit
/// as well, and the sum doesn't depend on how they are split up.
fn sum_available_observed<T: Ord>(
    observed: &[(&[T], IdentHashSum)],
    available: &[T],
) -> IdentHashSum {
    let mut result = IdentHashSum::default();
    for (set, idents) in observed {
        if set
            .iter()
            .any(|group| available.binary_search(group).is_ok())
        {
            result.add(*idents);
        }
    }
    result
}

/// See [`AsyncLoaderRelevantChunkGroups::canonicalize`]. All sets are sorted.
///
/// Usually the result is canonical: everything in `chunk_groups` (the union of `observed`) except
/// the members of observed sets that `available` misses. A set that `available` hits keeps `set ∩
/// available` (those chunk groups are in no missed set), and a missed set loses all of its members.
/// The result only depends on which sets are hit, so availabilities that make the same modules
/// available map to the same value. It can contain chunk groups that are not in `available`.
///
/// With `reaches_activatable`, it is `available ∩ chunk_groups` instead: a subset of `available`,
/// so tests that aren't observed can only lose availability (which emits a module again), never
/// gain it.
fn canonicalize_available<T: Copy + Ord + Hash>(
    observed: &[&[T]],
    chunk_groups: &[T],
    reaches_activatable: bool,
    available: &[T],
) -> Vec<T> {
    if reaches_activatable {
        return chunk_groups
            .iter()
            .copied()
            .filter(|group| available.binary_search(group).is_ok())
            .collect();
    }
    let mut missed = FxHashSet::default();
    for observed in observed {
        if observed
            .iter()
            .all(|group| available.binary_search(group).is_err())
        {
            missed.extend(observed.iter().copied());
        }
    }
    chunk_groups
        .iter()
        .copied()
        .filter(|group| !missed.contains(group))
        .collect()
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

/// The chunk groups by id, in the order they were found. A keyed cell, so a reader of one chunk
/// group (e.g. chunking that group) only depends on that entry: adding or changing another chunk
/// group doesn't invalidate it.
///
/// The order is observable to readers of the whole map, so equality is order-sensitive.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ChunkGroupsById(OrderedAutoMap<ChunkGroupId, ChunkGroup>);

/// The chunk groups of a module graph and the chunk groups of each module.
///
/// Every field is a cell of the same task, so this value itself never changes: readers depend on
/// the cells they read.
#[turbo_tasks::value]
pub struct ChunkGroupInfo {
    pub module_chunk_groups: ResolvedVc<ModuleToChunkGroups>,
    /// For each async module, the chunk groups that contain its async loader.
    pub async_loader_chunk_groups: ResolvedVc<ModuleToChunkGroups>,
    /// For each async module, the parts of an availability that chunking its async chunk group
    /// can observe. See [`AsyncLoaderRelevantChunkGroups`].
    pub async_loader_relevant_chunk_groups: ResolvedVc<AsyncLoaderRelevantChunkGroupsMap>,
    /// The chunk groups, see [`ChunkGroupsById`]. Read one chunk group with [`Vc::get`] (or
    /// [`ChunkGroupInfo::get_chunk_group`]) to depend only on that group.
    pub chunk_groups: ResolvedVc<ChunkGroupsById>,
    /// The ids of the chunk groups, see [`ChunkGroupIdsInGraph`].
    pub chunk_group_ids_in_graph: ResolvedVc<ChunkGroupIdsInGraph>,
    /// The members of every set in `module_chunk_groups` and `async_loader_chunk_groups`, for
    /// readers that look up many sets synchronously. Changes exactly when these maps gain or lose
    /// a set, so a reader of one of them whole doesn't gain a dependency by reading this too.
    pub chunk_group_sets: ResolvedVc<ChunkGroupSets>,
    /// In its own cell, so chunking, which only needs the heuristics, doesn't depend on the chunk
    /// groups.
    pub chunking_heuristics: ResolvedVc<ChunkingHeuristicsInfo>,
}

/// Chunking heuristics computed by [`compute_chunk_group_info`]. Chunk groups without clusters
/// and outside of priority routes have no entries, so adding such a chunk group doesn't change
/// the heuristics.
#[turbo_tasks::value]
#[derive(Debug, Default, Clone)]
pub struct ChunkingHeuristicsInfo {
    /// For each chunk group with clusters, the set of cluster IDs it belongs to. A cluster ID is
    /// the index of a configured cluster. A route's chunk group carries that route's clusters;
    /// chunk groups it pulls in inherit them.
    ///
    /// Example: `clusters[g] = [0, 2]` — chunk group `g` is part of clusters 0 and 2.
    pub clusters: FxHashMap<ChunkGroupId, Vec<u16>>,
    /// The chunk groups that belong to a priority route: the priority routes themselves, plus
    /// every chunk group they pull in.
    pub priority_routes: FxHashSet<ChunkGroupId>,
}

#[turbo_tasks::value_impl]
impl ChunkGroupInfo {
    #[turbo_tasks::function]
    pub fn module_chunk_groups(&self) -> Vc<ModuleToChunkGroups> {
        *self.module_chunk_groups
    }

    /// The members of every chunk group set of the graph, see [`ChunkGroupInfo::chunk_group_sets`].
    #[turbo_tasks::function]
    pub fn chunk_group_sets(&self) -> Vc<ChunkGroupSets> {
        *self.chunk_group_sets
    }

    /// The ids of the chunk groups of the graph, in a keyed cell, so checking whether a chunk
    /// group is part of the graph only depends on its own entry.
    #[turbo_tasks::function]
    pub fn chunk_group_ids_in_graph(&self) -> Vc<ChunkGroupIdsInGraph> {
        *self.chunk_group_ids_in_graph
    }

    /// The modules and async loaders grouped by the chunk groups that contain them, with the
    /// identity of each group. Computed once per graph, so that identifying what an availability
    /// makes available only needs to visit each distinct set of chunk groups, not each module.
    #[turbo_tasks::function]
    pub async fn ident_hashes_by_chunk_groups(&self) -> Result<Vc<IdentHashesByChunkGroups>> {
        let module_chunk_groups = self.module_chunk_groups.await?;
        let async_loader_chunk_groups = self.async_loader_chunk_groups.await?;
        let hashes = module_chunk_groups
            .iter()
            .map(|entry| (entry, false))
            .chain(async_loader_chunk_groups.iter().map(|entry| (entry, true)))
            .map(async |((module, &chunk_groups), is_loader)| {
                let ident = module.ident().to_string().await?;
                Ok((
                    chunk_groups,
                    if is_loader {
                        async_loader_ident_hash(&ident)
                    } else {
                        module_ident_hash(&ident)
                    },
                ))
            })
            .try_join()
            .await?;
        let mut by_chunk_groups = FxHashMap::<ChunkGroupSetId, IdentHashSum>::default();
        for (chunk_groups, hash) in hashes {
            by_chunk_groups
                .entry(chunk_groups)
                .or_default()
                .add_hash(hash);
        }
        let mut idents = by_chunk_groups
            .into_iter()
            .map(|(chunk_groups, idents)| IdentsInChunkGroups {
                chunk_groups,
                idents,
            })
            .collect::<Vec<_>>();
        // Hash map order. Sort, so that the value only changes when the buckets do, and for
        // `idents_in_chunk_groups`.
        idents.sort_unstable_by_key(|idents| idents.chunk_groups);
        Ok(Vc::cell(idents))
    }

    /// The keyed async module -> chunk groups containing its loader map. Read a single entry
    /// from it with [`Vc::get`] to depend only on that module rather than on all of
    /// [`ChunkGroupInfo`].
    #[turbo_tasks::function]
    pub fn async_loader_chunk_groups(&self) -> Vc<ModuleToChunkGroups> {
        *self.async_loader_chunk_groups
    }

    /// The chunk groups as a keyed map, see [`ChunkGroupsById`].
    #[turbo_tasks::function]
    pub fn chunk_groups(&self) -> Vc<ChunkGroupsById> {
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

    /// Returns the exact chunk groups that contain `module`, as derived while traversing the module
    /// graph.
    ///
    /// Only depends on the entry of `module`, not on the whole [`ChunkGroupInfo`].
    #[turbo_tasks::function]
    pub async fn get_chunk_groups_for_module(
        self: Vc<Self>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<InternedChunkGroupSet>> {
        Ok(match self.module_chunk_groups().get(&module).await? {
            Some(groups) => *groups.vc()?,
            None => Vc::cell(Box::default()),
        })
    }

    /// Returns the chunk groups containing loaders of `module`, including their transitive
    /// importers across async boundaries. Non-async groups terminate a path; an async cycle is
    /// visited only once.
    ///
    /// Only depends on the entries it visits, not on the whole [`ChunkGroupInfo`].
    #[turbo_tasks::function]
    pub async fn get_async_loader_ancestor_chunk_groups(
        self: Vc<Self>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<ChunkGroupIds>> {
        let loaders = self.async_loader_chunk_groups().keyed_reader().await?;
        let mut pending = vec![module];
        let mut visited = FxHashSet::default();
        let mut groups = FxIndexSet::default();
        while let Some(module) = pending.pop() {
            if !visited.insert(module) {
                continue;
            }
            if let Some(set) = loaders.get(&module) {
                for &group in set.ids().await?.iter() {
                    if !groups.insert(group) {
                        continue;
                    }
                    if let ChunkGroupKey::Async(parent_module) = &*group.key().await? {
                        pending.push(*parent_module);
                    }
                }
            }
        }
        drop(loaders);
        Ok(Vc::cell(groups.into_iter().collect()))
    }

    /// Returns the shared merged chunk group with `merge_tag` that `parent` is the parent of, if
    /// the graph produced one.
    ///
    /// A merge tag collects everything reachable through the tagged shared references of one
    /// parent group into a single group, so there is at most one such group per parent and tag.
    ///
    /// Only depends on the entry of that chunk group.
    #[turbo_tasks::function]
    pub async fn get_shared_merged_chunk_group(
        self: Vc<Self>,
        parent: ChunkGroupId,
        merge_tag: RcStr,
    ) -> Result<Vc<OptionChunkGroupId>> {
        let id = ChunkGroupId::new(ChunkGroupKey::SharedMerged { parent, merge_tag }).await?;
        let exists = self.chunk_groups().contains_key(&id).await?;
        Ok(Vc::cell(exists.then_some(id)))
    }
}

impl ChunkGroupInfo {
    /// Returns the registered chunk group identified by `key`.
    ///
    /// Chunking takes a [`ChunkGroupKey`] and resolves the group here, so a group's contents (e.g.
    /// the entries of a merged group) always come from the module graph rather than the caller.
    ///
    /// Interns `key` and reads its entry of the keyed [`ChunkGroupsById`] cell, so the caller
    /// depends only on that chunk group: adding or changing an unrelated chunk group doesn't
    /// invalidate it.
    ///
    /// This is deliberately *not* a `turbo_tasks::function`. Making it one would create a separate
    /// task per key argument, which is exactly the per-chunk-group overhead the keyed cell is meant
    /// to avoid.
    pub async fn get_chunk_group(self: Vc<Self>, key: ChunkGroupKey) -> Result<ChunkGroup> {
        let id = ChunkGroupId::new(key).await?;
        if let Some(chunk_group) = self.chunk_groups().get(&id).await? {
            Ok((*chunk_group).clone())
        } else if cfg!(debug_assertions) {
            // Only taken on the failure path, so the happy path keeps its narrow dependency.
            let chunk_groups = self.chunk_groups().await?;
            bail!(
                "Couldn't find chunk group {} in {}",
                id.debug_str().await?,
                chunk_groups
                    .values()
                    .map(|c| c.debug_str())
                    .try_join()
                    .await?
                    .join(", ")
            )
        } else {
            bail!("Couldn't find chunk group")
        }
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
    /// Callers that need an order of chunk groups that is the same in every cache sort by this
    /// (e.g. the isolated merged groups of a client reference, whose order decides the order of
    /// their CSS), so changing the rendering can reorder outputs.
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
    /// Debug output is free to diverge from it: change this wrapper rather than `ident_str`.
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
        let mut priority_routes: Bitset = Bitset::new();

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

        // Everything below is keyed by chunk group id, so it doesn't change when the chunk groups
        // are merely renumbered.
        let id_of = |index: u32| -> Result<ChunkGroupId> {
            chunk_group_ids
                .get(index as usize)
                .copied()
                .with_context(|| format!("chunk group {index} is out of range"))
        };

        // Intern every distinct set of chunk groups.
        let mut distinct_sets = FxIndexSet::<&Bitset>::default();
        distinct_sets.extend(module_chunk_groups.values());
        distinct_sets.extend(async_loader_chunk_groups.values());
        for relevant in async_loader_relevant_chunk_groups.values() {
            distinct_sets.extend(relevant.observed_chunk_groups.iter());
            distinct_sets.insert(&relevant.chunk_groups);
        }
        let set_members = distinct_sets
            .iter()
            .map(|set| set.iter().map(id_of).collect::<Result<Vec<_>>>())
            .collect::<Result<Vec<_>>>()?;
        let set_ids = set_members
            .iter()
            .map(|members| ChunkGroupSetId::new(members.clone()))
            .try_join()
            .await?;
        let set_id_of = |set: &Bitset| -> ChunkGroupSetId {
            set_ids[distinct_sets
                .get_index_of(set)
                .expect("every set of chunk groups is interned")]
        };

        let to_set_ids = |map: &FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>| {
            map.iter()
                .map(|(&module, set)| (module, set_id_of(set)))
                .collect::<FxHashMap<_, _>>()
        };
        let module_chunk_groups_by_set = to_set_ids(&module_chunk_groups);
        let async_loader_chunk_groups_by_set = to_set_ids(&async_loader_chunk_groups);
        let chunk_group_sets = module_chunk_groups
            .values()
            .chain(async_loader_chunk_groups.values())
            .map(|set| {
                let index = distinct_sets
                    .get_index_of(set)
                    .expect("every set of chunk groups is interned");
                (
                    set_ids[index],
                    set_members[index].clone().into_boxed_slice(),
                )
            })
            .collect::<FxHashMap<_, _>>();

        let async_loader_relevant_chunk_groups = async_loader_relevant_chunk_groups
            .iter()
            .map(|(&module, relevant)| {
                let mut observed_chunk_groups = relevant
                    .observed_chunk_groups
                    .iter()
                    .map(set_id_of)
                    .collect::<Vec<_>>();
                // Sort by id, so that an entry only changes when its sets do.
                observed_chunk_groups.sort_unstable();
                observed_chunk_groups.dedup();
                (
                    module,
                    AsyncLoaderRelevantChunkGroups {
                        observed_chunk_groups: observed_chunk_groups.into_boxed_slice(),
                        chunk_groups: set_id_of(&relevant.chunk_groups),
                        reaches_collecting_module: relevant.reaches_collecting_module,
                        reaches_activatable: relevant.reaches_activatable,
                    },
                )
            })
            .collect::<FxHashMap<_, _>>();

        let mut heuristics = ChunkingHeuristicsInfo::default();
        for (index, clusters) in clusters.iter().enumerate() {
            if !clusters.is_zero() {
                heuristics.clusters.insert(
                    id_of(index as u32)?,
                    clusters.iter().map(|id| id as u16).collect(),
                );
            }
        }
        for index in priority_routes.iter() {
            heuristics.priority_routes.insert(id_of(index)?);
        }

        let mut chunk_groups = OrderedAutoMap::default();
        for ((&id, key), merged_entries) in chunk_group_ids
            .iter()
            .zip(chunk_group_keys)
            .zip(chunk_groups_map.into_values())
        {
            let chunk_group = ChunkGroup {
                key,
                merged_entries: merged_entries.into_iter().collect(),
            };
            if chunk_groups.insert(id, chunk_group).is_some() {
                bail!(
                    "two chunk groups have the same key: {}",
                    id.debug_str().await?
                );
            }
        }

        Ok(ChunkGroupInfo {
            module_chunk_groups: ResolvedVc::cell(module_chunk_groups_by_set),
            async_loader_chunk_groups: ResolvedVc::cell(async_loader_chunk_groups_by_set),
            async_loader_relevant_chunk_groups: ResolvedVc::cell(
                async_loader_relevant_chunk_groups,
            ),
            chunk_group_ids_in_graph: ResolvedVc::cell(chunk_groups.keys().copied().collect()),
            chunk_groups: ResolvedVc::cell(chunk_groups),
            chunk_group_sets: ResolvedVc::cell(chunk_group_sets),
            chunking_heuristics: heuristics.resolved_cell(),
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

/// An async reference: `(referencing module, referenced module)`.
type AsyncReference = (ResolvedVc<Box<dyn Module>>, ResolvedVc<Box<dyn Module>>);

/// A shared reference: `(referencing module, referenced module, merge tag)`.
type SharedReference = (
    ResolvedVc<Box<dyn Module>>,
    ResolvedVc<Box<dyn Module>>,
    Option<RcStr>,
);

/// [`AsyncLoaderRelevantChunkGroups`] with chunk group indices, before the sets are interned.
struct RelevantChunkGroupIndices {
    observed_chunk_groups: Vec<Bitset>,
    chunk_groups: Bitset,
    reaches_collecting_module: bool,
    reaches_activatable: bool,
}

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
) -> Result<FxHashMap<ResolvedVc<Box<dyn Module>>, RelevantChunkGroupIndices>> {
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
            let observed_chunk_groups = sets
                .iter()
                .map(|set| observed_sets[set as usize].clone())
                .collect::<Vec<_>>();
            let mut chunk_groups = Bitset::new();
            for set in &observed_chunk_groups {
                chunk_groups |= set;
            }
            Some((
                module,
                RelevantChunkGroupIndices {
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

    use super::{IdentHashSum, canonicalize_available, sum_available_observed};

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

    /// [`canonicalize_available`] on bitsets.
    fn canonicalize(
        observed: &[Bitset],
        chunk_groups: &Bitset,
        reaches_activatable: bool,
        available: &Bitset,
    ) -> Bitset {
        let observed = observed
            .iter()
            .map(|set| set.iter().collect::<Vec<_>>())
            .collect::<Vec<_>>();
        canonicalize_available(
            &observed.iter().map(|set| &set[..]).collect::<Vec<_>>(),
            &chunk_groups.iter().collect::<Vec<_>>(),
            reaches_activatable,
            &available.iter().collect::<Vec<_>>(),
        )
        .into_iter()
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
                    let observed = &observed;
                    let mut by_hits = rustc_hash::FxHashMap::default();
                    for available in &all {
                        // Reaching an activatable chunk group only removes chunk groups.
                        let subset = canonicalize(observed, &chunk_groups, true, available);
                        assert!(subset.is_subset(available));
                        assert_eq!(hits(observed, available), hits(observed, &subset));

                        let canonical = canonicalize(observed, &chunk_groups, false, available);
                        assert_eq!(hits(observed, available), hits(observed, &canonical));
                        assert_eq!(
                            canonicalize(observed, &chunk_groups, false, &canonical),
                            canonical
                        );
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

    /// [`sum_available_observed`] on bitsets, with `idents[i]` belonging to `observed[i]`.
    fn sum(observed: &[Bitset], idents: &[IdentHashSum], available: &Bitset) -> IdentHashSum {
        let observed = observed
            .iter()
            .map(|set| set.iter().collect::<Vec<_>>())
            .collect::<Vec<_>>();
        sum_available_observed(
            &observed
                .iter()
                .zip(idents)
                .map(|(set, idents)| (&set[..], *idents))
                .collect::<Vec<_>>(),
            &available.iter().collect::<Vec<_>>(),
        )
    }

    /// Exhaustive like [`canonicalize_preserves_observed_tests`]: the available idents are the
    /// same for an availability and its canonical form, and they tell apart availabilities that
    /// answer an observed test differently.
    #[test]
    fn available_idents_identify_observed_tests() {
        let all = subsets(4);
        let non_empty = &all[1..];
        for (i, a) in non_empty.iter().enumerate() {
            for (j, b) in non_empty.iter().enumerate().skip(i) {
                for c in non_empty.iter().skip(j) {
                    let mut observed = vec![a.clone(), b.clone(), c.clone()];
                    observed.dedup();
                    let idents = (0..observed.len() as u64)
                        .map(|i| {
                            let mut idents = IdentHashSum::default();
                            idents.add_hash(0x9e37_79b9_7f4a_7c15u64.wrapping_mul(i + 1));
                            idents
                        })
                        .collect::<Vec<_>>();
                    let mut chunk_groups = Bitset::new();
                    for set in &observed {
                        chunk_groups |= set;
                    }
                    let mut by_sum = rustc_hash::FxHashMap::default();
                    for available in &all {
                        let canonical = canonicalize(&observed, &chunk_groups, false, available);
                        let idents_of_available = sum(&observed, &idents, available);
                        assert_eq!(idents_of_available, sum(&observed, &idents, &canonical));
                        let previous = by_sum
                            .entry(idents_of_available)
                            .or_insert_with(|| hits(&observed, available));
                        assert_eq!(*previous, hits(&observed, available));
                    }
                }
            }
        }
    }

    /// A new chunk group (e.g. a route) that shares a module with a hit set changes the
    /// canonical availability, but not the available idents.
    #[test]
    fn available_idents_ignore_unrelated_chunk_groups() {
        let set = |groups: &[u32]| groups.iter().copied().collect::<Bitset>();
        let ident = |hash: u64| {
            let mut idents = IdentHashSum::default();
            idents.add_hash(hash);
            idents
        };
        let mut both = ident(1);
        both.add(ident(2));
        let available = set(&[0]);

        // Modules 1 and 2 are in routes 0 and 1, module 3 in chunk group 2.
        let before = [set(&[0, 1]), set(&[2])];
        let before_idents = [both, ident(3)];
        // Route 3 is added and imports module 1.
        let after = [set(&[0, 1]), set(&[0, 1, 3]), set(&[2])];
        let after_idents = [ident(2), ident(1), ident(3)];

        let union = |observed: &[Bitset]| {
            let mut result = Bitset::new();
            for set in observed {
                result |= set;
            }
            result
        };
        assert_ne!(
            canonicalize(&before, &union(&before), false, &available),
            canonicalize(&after, &union(&after), false, &available),
        );
        assert_eq!(
            sum(&before, &before_idents, &available),
            sum(&after, &after_idents, &available),
        );
    }
}
