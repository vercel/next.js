use anyhow::{Context, Result, bail};
use turbo_bitset::Bitset;
use turbo_tasks::{FixintU64, ReadRef, ResolvedVc, Vc};
use turbo_tasks_hash::Xxh3Hash64Hasher;

use crate::module_graph::{
    ModuleGraph,
    chunk_group_info::{
        ChunkGroupIdent, ChunkGroupIdentSet, ChunkGroupKey, UnknownChunkGroups,
        chunk_group_idents_to_bitset, sort_chunk_group_idents,
    },
};

/// Chunk groups whose content is already available.
///
/// The members are identified by their [`ChunkGroupIdent`], not by their index in the
/// [`ChunkGroupInfo`] of the graph: indices shift whenever a chunk group is added or removed
/// earlier in the order. Holding identities keeps both the task identity *and* the content of an
/// availability unchanged when chunk groups are merely renumbered, so a renumbering does not
/// cascade through the chains of availabilities built with
/// [`AvailableChunkGroups::with_chunk_group`].
///
/// Whether an individual module is available is derived by intersecting the member indices
/// ([`available_chunk_group_indices`]) with the module's chunk group membership bitmap.
///
/// [`ChunkGroupInfo`]: crate::module_graph::chunk_group_info::ChunkGroupInfo
#[turbo_tasks::value]
#[derive(Clone, Debug)]
pub struct AvailableChunkGroups {
    /// The module graph whose chunk groups the members are.
    module_graph: ResolvedVc<ModuleGraph>,
    /// The available chunk groups, sorted and deduplicated by
    /// [`sort_chunk_group_idents`].
    members: Box<[ChunkGroupIdent]>,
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

/// The available chunk groups as indices into the current `ChunkGroupInfo` of `module_graph`.
///
/// Computed by a task per availability ([`AvailableChunkGroups::indices`]), so a renumbering
/// recomputes each availability's indices once instead of propagating through availability chains.
pub async fn available_chunk_group_indices(
    available: ResolvedVc<AvailableChunkGroups>,
    module_graph: ResolvedVc<ModuleGraph>,
) -> Result<ReadRef<AvailableChunkGroupIndices>> {
    available.await?.assert_module_graph(module_graph)?;
    available.indices().await
}

/// See [`available_chunk_group_indices`].
#[turbo_tasks::value(transparent)]
pub struct AvailableChunkGroupIndices(Bitset);

#[turbo_tasks::value_impl]
impl AvailableChunkGroups {
    /// The availability of a single chunk group.
    ///
    /// Keyed by the chunk group's identity rather than its index or [`ChunkGroupKey`]: both change
    /// when chunk groups are renumbered (a merged key holds its parent's index). A task keyed by a
    /// stale key would stay active and compute a membership for whatever chunk group that index
    /// means now, which cascades through every availability chained from it. See
    /// [`chunk_group_ident_of`] for the lookup.
    #[turbo_tasks::function]
    pub fn new(module_graph: ResolvedVc<ModuleGraph>, chunk_group: ChunkGroupIdent) -> Vc<Self> {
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
    pub fn from_chunk_groups(chunk_groups: ChunkGroupIdentSet) -> Result<Vc<Self>> {
        if chunk_groups.is_empty() {
            bail!("AvailableChunkGroups must not be empty");
        }
        Ok(Self {
            module_graph: chunk_groups.module_graph(),
            members: chunk_groups.idents().into(),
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
        chunk_group: ChunkGroupIdent,
    ) -> Result<Vc<Self>> {
        self.assert_module_graph(module_graph)?;
        let members = if self.members.contains(&chunk_group) {
            self.members.clone()
        } else {
            let mut members = Vec::with_capacity(self.members.len() + 1);
            members.extend_from_slice(&self.members);
            members.push(chunk_group);
            sort_chunk_group_idents(&mut members);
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
    pub fn with_chunk_groups(&self, chunk_groups: ChunkGroupIdentSet) -> Result<Vc<Self>> {
        self.assert_module_graph(chunk_groups.module_graph())?;
        let mut members = Vec::with_capacity(self.members.len() + chunk_groups.idents().len());
        members.extend_from_slice(&self.members);
        members.extend_from_slice(chunk_groups.idents());
        sort_chunk_group_idents(&mut members);
        Ok(Self {
            module_graph: self.module_graph,
            members: members.into_boxed_slice(),
        }
        .cell())
    }

    /// The members as indices into the current `ChunkGroupInfo`. See
    /// [`available_chunk_group_indices`].
    ///
    /// A member that is no longer a chunk group of the graph is left out, the conservative
    /// direction: it can only lead to a module being emitted again, never to one being omitted.
    #[turbo_tasks::function]
    pub async fn indices(&self) -> Result<Vc<AvailableChunkGroupIndices>> {
        Ok(Vc::cell(
            chunk_group_idents_to_bitset(
                self.module_graph,
                &self.members,
                UnknownChunkGroups::Skip,
            )
            .await?,
        ))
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
        let to = module_graph
            .chunk_group_info()
            .chunk_group_ident_to_index()
            .keyed_reader()
            .await?;
        let members = self
            .members
            .iter()
            .copied()
            .filter(|ident| to.contains_key(ident))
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
    pub async fn modules_hash(self: Vc<Self>) -> Result<Vc<FixintU64>> {
        let module_graph = self.await?.module_graph;
        let modules = module_graph
            .chunk_group_info()
            .module_ident_hashes_by_chunk_groups()
            .await?;
        let available = self.indices().await?;
        let (mut sum, mut count) = (0u64, 0u64);
        for modules in modules.iter() {
            if !modules.chunk_groups.is_disjoint(&available) {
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
    /// [`ChunkGroupInfo::chunk_group_ident_to_name_hash`], never from task ids or indices.
    ///
    /// [`ChunkGroupInfo::chunk_group_ident_to_name_hash`]:
    /// crate::module_graph::chunk_group_info::ChunkGroupInfo::chunk_group_ident_to_name_hash
    #[turbo_tasks::function]
    pub async fn hash(&self) -> Result<Vc<FixintU64>> {
        // One read of the whole map rather than a keyed read per member: see
        // `chunk_group_idents_to_bitset`.
        let name_hashes = self
            .module_graph
            .chunk_group_info()
            .chunk_group_ident_to_name_hash()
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

/// The identity of the chunk group `key` of `module_graph`. Only depends on that key's entry of
/// the keyed key-to-identity map, so the caller only re-runs when this key's identity changes.
pub async fn chunk_group_ident_of(
    module_graph: ResolvedVc<ModuleGraph>,
    key: ChunkGroupKey,
) -> Result<ChunkGroupIdent> {
    Ok(*module_graph
        .chunk_group_info()
        .chunk_group_key_to_ident()
        .get(&key)
        .await?
        .context("chunk group is not part of the module graph")?)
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
    use turbo_tasks::OrderedAutoSet;

    use crate::{
        chunk::available_chunk_groups::hash_chunk_group_ident_hashes,
        module_graph::chunk_group_info::{ChunkGroupId, ChunkGroupKey, chunk_group_ident_hash},
    };

    fn isolated_merged(parent: usize, merge_tag: &str) -> ChunkGroupKey {
        ChunkGroupKey::IsolatedMerged {
            parent: ChunkGroupId::from(parent),
            merge_tag: merge_tag.into(),
        }
    }

    fn shared_merged(parent: usize, merge_tag: &str) -> ChunkGroupKey {
        ChunkGroupKey::SharedMerged {
            parent: ChunkGroupId::from(parent),
            merge_tag: merge_tag.into(),
        }
    }

    /// The hash `AvailableChunkGroups::hash` produces for the chunk groups `ids` of `keys`.
    ///
    /// Hashes the keys the way `ChunkGroupInfo::chunk_group_ident_hashes` does. Every key here is
    /// module-free, so rendering resolves no module idents and needs no turbo-tasks context.
    async fn hash_of(keys: &OrderedAutoSet<ChunkGroupKey>, ids: &[u32]) -> u64 {
        let mut hashes = Vec::new();
        for &id in ids {
            hashes.push(chunk_group_ident_hash(
                &keys
                    .get_index(id as usize)
                    .unwrap()
                    .ident_str(keys)
                    .await
                    .expect("rendering a chunk group without modules cannot fail"),
            ));
        }
        hash_chunk_group_ident_hashes(hashes)
    }

    #[tokio::test]
    async fn hash_does_not_depend_on_chunk_group_order() {
        // The same chunk groups, discovered in a different order by each graph, so the same
        // availability is a *different* set of indices in each: {0,2} here, {2,1} there.
        let one = OrderedAutoSet::from_iter([
            ChunkGroupKey::Entry(vec![]),
            ChunkGroupKey::SharedMultiple(vec![]),
            isolated_merged(0, "x"),
        ]);
        let other = OrderedAutoSet::from_iter([
            ChunkGroupKey::SharedMultiple(vec![]),
            isolated_merged(2, "x"),
            ChunkGroupKey::Entry(vec![]),
        ]);

        // Hashing the bitmaps would compare {0,2} against {1,2} and call the same availability
        // different.
        assert_eq!(
            hash_of(&one, &[0, 2]).await,
            hash_of(&other, &[2, 1]).await,
            "the same chunk groups must hash equally regardless of their index"
        );
    }

    #[tokio::test]
    async fn hash_distinguishes_equal_indices_in_different_graphs() {
        // This is the collision that motivated hashing identities: when a consumer builds more
        // than one module graph, the same index denotes an unrelated chunk group in each, so
        // hashing the bitmap made two different availabilities claim one output path.
        let one = OrderedAutoSet::from_iter([
            ChunkGroupKey::Entry(vec![]),
            ChunkGroupKey::SharedMultiple(vec![]),
        ]);
        let other = OrderedAutoSet::from_iter([
            ChunkGroupKey::SharedMultiple(vec![]),
            ChunkGroupKey::Entry(vec![]),
        ]);

        // Both are the bitmap {0}, but they mean different chunk groups.
        assert_ne!(
            hash_of(&one, &[0]).await,
            hash_of(&other, &[0]).await,
            "different chunk groups must not share a hash just because they share an index"
        );
    }

    #[tokio::test]
    async fn hash_distinguishes_different_chunk_groups() {
        let keys = OrderedAutoSet::from_iter([
            ChunkGroupKey::Entry(vec![]),
            ChunkGroupKey::SharedMultiple(vec![]),
            isolated_merged(0, "x"),
            isolated_merged(0, "y"),
        ]);

        // Different variants, different merge tags and different set sizes must all stay apart.
        assert_ne!(hash_of(&keys, &[0]).await, hash_of(&keys, &[1]).await);
        assert_ne!(hash_of(&keys, &[2]).await, hash_of(&keys, &[3]).await);
        assert_ne!(hash_of(&keys, &[0]).await, hash_of(&keys, &[0, 1]).await);
    }

    #[tokio::test]
    async fn chunk_group_with_unknown_parent_is_an_error() {
        // A key can carry a parent index from another (e.g. newer) `ChunkGroupInfo` than `keys`.
        let nested_entry = ChunkGroupKey::NestedEntry {
            parent: ChunkGroupId::from(1),
            entries: vec![],
        };
        for key in [isolated_merged(1, "x"), shared_merged(1, "x"), nested_entry] {
            let keys = OrderedAutoSet::from_iter([key]);
            let error = keys
                .get_index(0)
                .unwrap()
                .ident_str(&keys)
                .await
                .expect_err("an unknown parent must be reported as an error");

            assert!(
                error
                    .to_string()
                    .contains("parent chunk group 1 is not a known chunk group"),
                "unexpected error: {error:?}"
            );
        }
    }

    #[tokio::test]
    async fn hash_never_contains_a_chunk_group_index() {
        // A merged group identifies its parent by index. Two graphs that agree on the groups but
        // not on their order must still render the parent identically.
        let one =
            OrderedAutoSet::from_iter([ChunkGroupKey::Entry(vec![]), isolated_merged(0, "x")]);
        let other = OrderedAutoSet::from_iter([
            ChunkGroupKey::SharedMultiple(vec![]),
            ChunkGroupKey::Entry(vec![]),
            isolated_merged(1, "x"),
        ]);

        assert_eq!(hash_of(&one, &[1]).await, hash_of(&other, &[2]).await);
    }
}
