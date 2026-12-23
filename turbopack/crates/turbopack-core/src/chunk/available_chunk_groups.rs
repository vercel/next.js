use anyhow::{Context, Result, bail};
use rustc_hash::FxHashSet;
use turbo_tasks::{FixintU64, ReadRef, ResolvedVc, Vc};

use crate::{
    module::Module,
    module_graph::{
        ModuleGraph,
        chunk_group_info::{ChunkGroupId, ChunkGroupSetId, IdentHashSum, sort_chunk_group_ids},
    },
};

/// Chunk groups whose content is already available.
///
/// The members are identified by their [`ChunkGroupId`], not by their index in the
/// [`ChunkGroupInfo`] of the graph: indices shift whenever a chunk group is added or removed
/// earlier in the order. Holding identities keeps both the task identity *and* the content of an
/// availability unchanged when chunk groups are merely renumbered, so a renumbering does not
/// cascade through the chains of availabilities built with
/// [`AvailableChunkGroups::with_chunk_group`].
///
/// Whether an individual module is available is derived by intersecting the members with the
/// module's chunk groups.
///
/// [`ChunkGroupInfo`]: crate::module_graph::chunk_group_info::ChunkGroupInfo
#[turbo_tasks::value]
#[derive(Clone, Debug)]
pub struct AvailableChunkGroups {
    /// The module graph whose chunk groups the members are.
    module_graph: ResolvedVc<ModuleGraph>,
    /// The available chunk groups, sorted and deduplicated by
    /// [`sort_chunk_group_ids`].
    members: Box<[ChunkGroupId]>,
}

impl AvailableChunkGroups {
    /// Errors when `module_graph` is not the graph these chunk groups belong to.
    ///
    /// This is an error rather than a panic: with eventual consistency a graph can briefly be
    /// paired with availability computed for another graph, and the computation is retried once
    /// the data is consistent again.
    pub fn assert_module_graph(&self, module_graph: ResolvedVc<ModuleGraph>) -> Result<()> {
        if self.module_graph != module_graph {
            bail!(
                "AvailableChunkGroups was created for a different ModuleGraph; use \
                 AvailableChunkGroups::translate to move it to another graph. (expected {:?}, got \
                 {:?})",
                self.module_graph,
                module_graph
            );
        }
        Ok(())
    }
}

impl AvailableChunkGroups {
    /// The available chunk groups, sorted by [`sort_chunk_group_ids`].
    pub fn members(&self) -> &[ChunkGroupId] {
        &self.members
    }
}

/// Reads `available` and checks that it belongs to `module_graph`.
pub async fn available_chunk_groups_of(
    available: ResolvedVc<AvailableChunkGroups>,
    module_graph: ResolvedVc<ModuleGraph>,
) -> Result<ReadRef<AvailableChunkGroups>> {
    let available = available.await?;
    available.assert_module_graph(module_graph)?;
    Ok(available)
}

#[turbo_tasks::value_impl]
impl AvailableChunkGroups {
    /// The availability of a single chunk group.
    ///
    /// Keyed by the chunk group's identity rather than its index: indices change when chunk groups
    /// are renumbered. A task keyed by a stale index would stay active and compute a membership for
    /// whatever chunk group that index means now, which cascades through every availability
    /// chained from it.
    #[turbo_tasks::function]
    pub fn new(module_graph: ResolvedVc<ModuleGraph>, chunk_group: ChunkGroupId) -> Vc<Self> {
        Self {
            module_graph,
            members: Box::new([chunk_group]),
        }
        .cell()
    }

    /// Creates the set of `chunk_groups`, which must not be empty.
    ///
    /// Equal sets of the same graph share one cell, no matter how they were computed. Narrowing an
    /// availability down to the chunk groups that matter for a chunk group goes through here, so
    /// availabilities that only differed in irrelevant chunk groups become identical task inputs.
    #[turbo_tasks::function]
    pub async fn from_chunk_groups(
        module_graph: ResolvedVc<ModuleGraph>,
        chunk_groups: ChunkGroupSetId,
    ) -> Result<Vc<Self>> {
        let members = chunk_groups.ids().await?;
        if members.is_empty() {
            bail!("AvailableChunkGroups must not be empty");
        }
        Ok(Self {
            module_graph,
            members: members.iter().copied().collect(),
        }
        .cell())
    }

    /// Adds `chunk_group` to the set. Adding a chunk group that is already available is a no-op:
    /// a chunk group can be reached again further down a chunking chain, and availability is a
    /// set, not a count.
    ///
    /// Keyed by identity for the same reason as [`AvailableChunkGroups::new`], and a pure set
    /// operation, so neither its identity nor its result change when chunk groups are renumbered.
    #[turbo_tasks::function]
    pub fn with_chunk_group(
        &self,
        module_graph: ResolvedVc<ModuleGraph>,
        chunk_group: ChunkGroupId,
    ) -> Result<Vc<Self>> {
        self.assert_module_graph(module_graph)?;
        let members = if self.members.contains(&chunk_group) {
            self.members.clone()
        } else {
            let mut members = Vec::with_capacity(self.members.len() + 1);
            members.extend_from_slice(&self.members);
            members.push(chunk_group);
            sort_chunk_group_ids(&mut members);
            members.into_boxed_slice()
        };
        Ok(Self {
            module_graph: self.module_graph,
            members,
        }
        .cell())
    }

    /// Adds all `chunk_groups` to the set. The result is the same as chaining
    /// [`AvailableChunkGroups::with_chunk_group`] for each of them, but it is one task instead of
    /// one per chunk group. A chunk group made of many chunk groups (the client reference proxies
    /// of a page, for example) would otherwise create a chain of availabilities, and only the last
    /// one of each chain is ever used.
    #[turbo_tasks::function]
    pub async fn with_chunk_groups(
        &self,
        module_graph: ResolvedVc<ModuleGraph>,
        chunk_groups: ChunkGroupSetId,
    ) -> Result<Vc<Self>> {
        self.assert_module_graph(module_graph)?;
        let chunk_groups = chunk_groups.ids().await?;
        let mut members = Vec::with_capacity(self.members.len() + chunk_groups.len());
        members.extend_from_slice(&self.members);
        members.extend_from_slice(&chunk_groups);
        sort_chunk_group_ids(&mut members);
        Ok(Self {
            module_graph: self.module_graph,
            members: members.into_boxed_slice(),
        }
        .cell())
    }

    /// Re-expresses this availability in terms of `module_graph`.
    ///
    /// Members are identities, which mean the same in every graph, so this only drops the chunk
    /// groups that the target graph doesn't know. That is the conservative direction: it can only
    /// lead to a module being emitted again, never to one being omitted.
    #[turbo_tasks::function]
    pub async fn translate(&self, module_graph: ResolvedVc<ModuleGraph>) -> Result<Vc<Self>> {
        if self.module_graph == module_graph {
            return Ok(Self {
                module_graph,
                members: self.members.clone(),
            }
            .cell());
        }
        // Only membership matters here, so don't depend on the contents of the chunk groups.
        let to = module_graph
            .chunk_group_info()
            .chunk_group_ids_in_graph()
            .keyed_reader()
            .await?;
        let members = self
            .members
            .iter()
            .copied()
            .filter(|id| to.contains_key(id))
            .collect();
        drop(to);
        Ok(Self {
            module_graph,
            members,
        }
        .cell())
    }

    /// A hash identifying the modules and async loaders that are available: those in a chunk
    /// group of this set.
    ///
    /// Unlike a hash of the chunk groups, it is the same in every cache (chunk group ids are
    /// cache-local), and it doesn't change when chunk groups that aren't available change.
    #[turbo_tasks::function]
    pub async fn modules_hash(&self) -> Result<Vc<FixintU64>> {
        let chunk_group_info = self.module_graph.chunk_group_info();
        let hashes = chunk_group_info.ident_hashes_by_chunk_groups().await?;
        // Both change whenever a module's chunk groups do, so reading them whole costs no extra
        // invalidation.
        let sets = chunk_group_info.chunk_group_sets().await?;
        let available = self.members.iter().copied().collect::<FxHashSet<_>>();
        let mut result = IdentHashSum::default();
        for idents in hashes.iter() {
            let members = sets
                .get(&idents.chunk_groups)
                .context("a set of chunk groups of a module is not part of the module graph")?;
            if members.iter().any(|member| available.contains(member)) {
                result.add(idents.idents);
            }
        }
        Ok(Vc::cell(result.finish()))
    }

    /// A hash identifying this availability as seen by the async chunk group of `module` (and
    /// everything chunked from it), for the names of its async loader and the assets behind it.
    ///
    /// Equal hashes produce equal chunks. Usually it identifies the modules and async loaders of
    /// the observed sets that this availability hits (see
    /// [`AsyncLoaderRelevantChunkGroups::available_idents`]), so it doesn't change when a chunk
    /// group that isn't available joins those sets, e.g. when a route is added that shares
    /// modules with the async chunk group. The canonical availability of an async loader (see
    /// [`crate::chunk::availability_info::AvailabilityInfo::canonicalize_for_async_loader`])
    /// contains such chunk groups, so a hash of its members would change. Without relevant chunk
    /// groups, it falls back to [`AvailableChunkGroups::modules_hash`].
    ///
    /// [`AsyncLoaderRelevantChunkGroups::available_idents`]:
    /// crate::module_graph::chunk_group_info::AsyncLoaderRelevantChunkGroups::available_idents
    #[turbo_tasks::function]
    pub async fn async_loader_hash(
        self: Vc<Self>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<FixintU64>> {
        let this = self.await?;
        let chunk_group_info = this.module_graph.chunk_group_info();
        let Some(relevant) = chunk_group_info
            .async_loader_relevant_chunk_groups()
            .get(&module)
            .await?
        else {
            return Ok(self.modules_hash());
        };
        let hashes = chunk_group_info.ident_hashes_by_chunk_groups().await?;
        Ok(
            match relevant.available_idents(&this.members, &hashes).await? {
                Some(idents) => Vc::cell(idents.finish()),
                None => self.modules_hash(),
            },
        )
    }
}
