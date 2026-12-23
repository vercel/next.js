use anyhow::{Context, Result, bail};
use rustc_hash::FxHashSet;
use turbo_tasks::{FixintU64, ReadRef, ResolvedVc, Vc};
use turbo_tasks_hash::Xxh3Hash64Hasher;

use crate::module_graph::{
    ModuleGraph,
    chunk_group_info::{ChunkGroupId, ChunkGroupSetId, sort_chunk_group_ids},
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

    /// A hash identifying the modules that are available, unlike [`AvailableChunkGroups::hash`],
    /// which identifies the chunk groups. Chunk group identities depend on the shape of the whole
    /// module graph, so they can change while the same modules stay available.
    #[turbo_tasks::function]
    pub async fn modules_hash(&self) -> Result<Vc<FixintU64>> {
        let chunk_group_info = self.module_graph.chunk_group_info();
        let modules = chunk_group_info
            .module_ident_hashes_by_chunk_groups()
            .await?;
        // Both change whenever a module's chunk groups do, so reading them whole costs no extra
        // invalidation.
        let sets = chunk_group_info.chunk_group_sets().await?;
        let available = self.members.iter().copied().collect::<FxHashSet<_>>();
        let (mut sum, mut count) = (0u64, 0u64);
        for modules in modules.iter() {
            let members = sets
                .get(&modules.chunk_groups)
                .context("a set of chunk groups of a module is not part of the module graph")?;
            if members.iter().any(|member| available.contains(member)) {
                sum = sum.wrapping_add(modules.ident_hash_sum);
                count += modules.count;
            }
        }
        let mut hasher = Xxh3Hash64Hasher::new();
        hasher.write_value(count);
        hasher.write_value(sum);
        Ok(Vc::cell(hasher.finish()))
    }

    /// A hash identifying the available chunk groups, used to distinguish assets that are
    /// generated for different availability.
    ///
    /// This value reaches asset idents and therefore output file names (see
    /// [`crate::chunk::availability_info::AvailabilityInfo::ident`]), so it must mean the same
    /// thing in every cache. It is derived from the rendered identity of each available chunk
    /// group (module idents and merge tags), through
    /// [`ChunkGroupInfo::chunk_group_id_to_name_hash`], never from task ids or indices.
    ///
    /// [`ChunkGroupInfo::chunk_group_id_to_name_hash`]:
    /// crate::module_graph::chunk_group_info::ChunkGroupInfo::chunk_group_id_to_name_hash
    #[turbo_tasks::function]
    pub async fn hash(&self) -> Result<Vc<FixintU64>> {
        // One read of the whole map rather than a keyed read per member: every keyed read is
        // persisted as a forward edge in the reader and a reverse edge on the map, which for
        // availabilities with many members costs more cache than the narrower invalidation saves.
        let name_hashes = self
            .module_graph
            .chunk_group_info()
            .chunk_group_id_to_name_hash()
            .await?;
        let hashes = self
            .members
            .iter()
            .map(|ident| {
                name_hashes
                    .get(ident)
                    .copied()
                    .context("an available chunk group is not part of the module graph")
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Vc::cell(hash_chunk_group_ident_hashes(hashes)))
    }
}

/// Hashes the identity hashes of the available chunk groups.
///
/// The hashes are sorted first: chunk groups are iterated in index order, which differs between
/// graphs, so the set has to be put into an order that only depends on the identities themselves.
fn hash_chunk_group_ident_hashes(mut hashes: Vec<u64>) -> u64 {
    hashes.sort_unstable();

    let mut hasher = Xxh3Hash64Hasher::new();
    hasher.write_value(hashes.len());
    for hash in hashes {
        hasher.write_value(hash);
    }
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use anyhow::Result;
    use turbo_tasks::{Completion, OperationVc, TurboTasks, Vc};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

    use crate::{
        chunk::available_chunk_groups::hash_chunk_group_ident_hashes,
        module_graph::chunk_group_info::{ChunkGroupId, ChunkGroupKey, chunk_group_ident_hash},
    };

    async fn isolated_merged(parent: &ChunkGroupKey, merge_tag: &str) -> Result<ChunkGroupKey> {
        Ok(ChunkGroupKey::IsolatedMerged {
            parent: ChunkGroupId::new(parent.clone()).await?,
            merge_tag: merge_tag.into(),
        })
    }

    /// The hash `AvailableChunkGroups::hash` produces for the chunk groups `keys`, in this order.
    ///
    /// Hashes the keys the way `ChunkGroupInfo::chunk_group_id_to_name_hash` does. Every key here
    /// is module-free, so rendering resolves no module idents.
    async fn hash_of(keys: &[&ChunkGroupKey]) -> Result<u64> {
        let mut hashes = Vec::new();
        for key in keys {
            hashes.push(chunk_group_ident_hash(&key.ident_str().await?));
        }
        Ok(hash_chunk_group_ident_hashes(hashes))
    }

    async fn run(operation: fn() -> OperationVc<Completion>) {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            operation().read_strongly_consistent().await?;
            Ok(())
        })
        .await
        .unwrap();
    }

    #[turbo_tasks::function(operation, root)]
    async fn hash_does_not_depend_on_chunk_group_order_operation() -> Result<Vc<Completion>> {
        // Chunk groups are iterated in index order, which differs between graphs.
        let entry = ChunkGroupKey::Entry(vec![]);
        let shared = ChunkGroupKey::SharedMultiple(vec![]);
        let merged = isolated_merged(&entry, "x").await?;
        assert_eq!(
            hash_of(&[&entry, &shared, &merged]).await?,
            hash_of(&[&merged, &entry, &shared]).await?,
            "the same chunk groups must hash equally regardless of their order"
        );
        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn hash_does_not_depend_on_chunk_group_order() {
        run(hash_does_not_depend_on_chunk_group_order_operation).await
    }

    #[turbo_tasks::function(operation, root)]
    async fn hash_distinguishes_different_chunk_groups_operation() -> Result<Vc<Completion>> {
        let entry = ChunkGroupKey::Entry(vec![]);
        let shared = ChunkGroupKey::SharedMultiple(vec![]);
        let merged_x = isolated_merged(&entry, "x").await?;
        let merged_y = isolated_merged(&entry, "y").await?;
        let merged_x_of_shared = isolated_merged(&shared, "x").await?;

        // Different variants, merge tags, parents and set sizes must all stay apart.
        assert_ne!(hash_of(&[&entry]).await?, hash_of(&[&shared]).await?);
        assert_ne!(hash_of(&[&merged_x]).await?, hash_of(&[&merged_y]).await?);
        assert_ne!(
            hash_of(&[&merged_x]).await?,
            hash_of(&[&merged_x_of_shared]).await?
        );
        assert_ne!(
            hash_of(&[&entry]).await?,
            hash_of(&[&entry, &shared]).await?
        );
        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn hash_distinguishes_different_chunk_groups() {
        run(hash_distinguishes_different_chunk_groups_operation).await
    }

    #[turbo_tasks::function(operation, root)]
    async fn merged_chunk_group_renders_its_parent_operation() -> Result<Vc<Completion>> {
        // The parent is referenced by id, which is cache-local, so the rendering (and with it
        // every output name) must spell out the parent's key instead.
        let entry = ChunkGroupKey::Entry(vec![]);
        let merged = isolated_merged(&entry, "x").await?;
        assert_eq!(
            merged.ident_str().await?,
            r#"IsolatedMerged { parent: Entry([]), merge_tag: "x" }"#
        );
        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn merged_chunk_group_renders_its_parent() {
        run(merged_chunk_group_renders_its_parent_operation).await
    }
}
