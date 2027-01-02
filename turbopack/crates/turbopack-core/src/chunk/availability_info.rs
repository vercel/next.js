use anyhow::Result;
use bincode::{Decode, Encode};
use bitfield::bitfield;
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, ShrinkToFit, TryJoinIterExt, Vc};

use crate::{
    chunk::available_chunk_groups::{
        AvailableChunkGroups, available_chunk_group_indices, chunk_group_ident_of,
    },
    module::{Module, Modules},
    module_graph::{
        ModuleGraph,
        chunk_group_info::{
            AsyncLoaderRelevantChunkGroupsMap, ChunkGroupIdentSet, ChunkGroupKey,
            chunk_group_ident_set_of_indices,
        },
        module_batch::ChunkableModuleOrBatch,
    },
};

bitfield! {
    #[turbo_tasks::task_input]
    #[derive(Clone, Copy, Default, PartialEq, Eq, Hash, Encode, Decode)]
    pub struct AvailabilityFlags(u8);
    impl Debug;
    pub is_in_async_module, set_is_in_async_module: 0;
    pub is_in_web_worker, set_is_in_web_worker: 1;
    pub is_in_async_cycle, set_is_in_async_cycle: 2;
}

#[turbo_tasks::task_input]
#[derive(Eq, PartialEq, Hash, Clone, Copy, Debug, Encode, Decode)]
pub struct AvailabilityInfo {
    flags: AvailabilityFlags,
    /// Chunk groups whose contents are already available.
    available_chunk_groups: Option<ResolvedVc<AvailableChunkGroups>>,
    /// The root ChunkGroup::Entry
    entry_group: Option<ResolvedVc<Modules>>,
}

impl AvailabilityInfo {
    pub fn root() -> Self {
        Self {
            flags: AvailabilityFlags::default(),
            available_chunk_groups: None,
            entry_group: None,
        }
    }

    pub fn available_chunk_groups(&self) -> Option<ResolvedVc<AvailableChunkGroups>> {
        self.available_chunk_groups
    }

    pub async fn with_chunk_group(
        self,
        module_graph: ResolvedVc<ModuleGraph>,
        chunk_group: ChunkGroupKey,
    ) -> Result<Self> {
        // Resolve the key to the chunk group's identity here, in the caller, so the availability
        // tasks are keyed by identity. See `AvailableChunkGroups::new`.
        let chunk_group = chunk_group_ident_of(module_graph, chunk_group).await?;
        Ok(Self {
            flags: self.flags,
            available_chunk_groups: Some(
                if let Some(available_chunk_groups) = self.available_chunk_groups {
                    available_chunk_groups
                        .with_chunk_group(*module_graph, chunk_group)
                        .to_resolved()
                        .await?
                } else {
                    AvailableChunkGroups::new(*module_graph, chunk_group)
                        .to_resolved()
                        .await?
                },
            ),
            entry_group: self.entry_group,
        })
    }

    /// Adds all `chunk_groups` at once. The same as calling [`AvailabilityInfo::with_chunk_group`]
    /// for each of them, but with one availability task instead of a chain of one per chunk group.
    pub async fn with_chunk_groups(
        self,
        module_graph: ResolvedVc<ModuleGraph>,
        chunk_groups: impl IntoIterator<Item = ChunkGroupKey>,
    ) -> Result<Self> {
        let mut chunk_groups = chunk_groups.into_iter().collect::<Vec<_>>();
        if chunk_groups.len() <= 1 {
            // Keep the task identities of the common single chunk group case.
            return match chunk_groups.pop() {
                Some(chunk_group) => self.with_chunk_group(module_graph, chunk_group).await,
                None => Ok(self),
            };
        }
        // Resolve the keys to identities here, in the caller, so the availability task is keyed by
        // identity. See `AvailableChunkGroups::new`.
        let idents = chunk_groups
            .into_iter()
            .map(|chunk_group| chunk_group_ident_of(module_graph, chunk_group))
            .try_join()
            .await?;
        let chunk_groups = ChunkGroupIdentSet::from_idents(module_graph, idents);
        Ok(Self {
            flags: self.flags,
            available_chunk_groups: Some(
                if let Some(available_chunk_groups) = self.available_chunk_groups {
                    available_chunk_groups
                        .with_chunk_groups(chunk_groups)
                        .to_resolved()
                        .await?
                } else {
                    AvailableChunkGroups::from_chunk_groups(chunk_groups)
                        .to_resolved()
                        .await?
                },
            ),
            entry_group: self.entry_group,
        })
    }

    /// Whether the module or module batch is already part of one of the available chunk groups.
    pub async fn is_available(
        &self,
        module_graph: ResolvedVc<ModuleGraph>,
        item: ChunkableModuleOrBatch,
    ) -> Result<bool> {
        let Some(available_chunk_groups) = self.available_chunk_groups else {
            return Ok(false);
        };
        let module = match item {
            ChunkableModuleOrBatch::Module(module) => ResolvedVc::upcast(module),
            // All modules of a batch have the same chunk groups, so the first one is
            // representative.
            ChunkableModuleOrBatch::Batch(batch) => match batch.await?.modules.first() {
                Some(&module) => ResolvedVc::upcast(module),
                None => return Ok(false),
            },
            ChunkableModuleOrBatch::None(_) => return Ok(false),
        };
        let available = available_chunk_group_indices(available_chunk_groups, module_graph).await?;
        // A keyed read of the one module's chunk groups, so this neither depends on the whole
        // `ChunkGroupInfo` nor on the chunk groups of other modules.
        Ok(module_graph
            .chunk_group_info()
            .module_chunk_groups()
            .get(&module)
            .await?
            .is_some_and(|groups| !groups.is_disjoint(&available)))
    }

    pub fn in_async_module(self) -> Self {
        let mut flags = self.flags;
        flags.set_is_in_async_module(true);
        Self {
            flags,
            available_chunk_groups: self.available_chunk_groups,
            entry_group: self.entry_group,
        }
    }

    pub fn is_in_async_module(&self) -> bool {
        self.flags.is_in_async_module()
    }

    pub fn in_web_worker(self) -> Self {
        let mut flags = self.flags;
        flags.set_is_in_web_worker(true);
        Self {
            flags,
            available_chunk_groups: self.available_chunk_groups,
            entry_group: self.entry_group,
        }
    }

    pub fn is_in_web_worker(&self) -> bool {
        self.flags.is_in_web_worker()
    }

    /// Marks (or unmarks) the inner variant of an async chunk group that is part of a cycle of
    /// async chunk groups (see
    /// [`crate::module_graph::chunk_group_info::AsyncCyclesMap`]).
    ///
    /// When chunk paths are hashes of chunk content, an async loader embeds the content hashes of
    /// the chunks it loads, so two async chunk groups that load each other would make the content
    /// of their chunks depend on itself. Such async chunk groups are therefore created in two
    /// variants:
    /// - The outer variant is loaded from outside the cycle. It contains the async loaders of all
    ///   members of the cycle, which load the inner variants.
    /// - The inner variant is loaded from inside the cycle. It contains no async loaders of the
    ///   members of the cycle: an outer variant has loaded them already.
    ///
    /// Async loaders in the cycle only load inner variants, which load no async loaders of the
    /// cycle, so no chunk depends on its own content.
    pub fn in_async_cycle(self, in_async_cycle: bool) -> Self {
        let mut flags = self.flags;
        flags.set_is_in_async_cycle(in_async_cycle);
        Self {
            flags,
            available_chunk_groups: self.available_chunk_groups,
            entry_group: self.entry_group,
        }
    }

    /// Whether this is the availability of the inner variant of an async chunk group in a cycle,
    /// see [`AvailabilityInfo::in_async_cycle`].
    pub fn is_in_async_cycle(&self) -> bool {
        self.flags.is_in_async_cycle()
    }

    pub fn with_entry_group(self, entry_group: ResolvedVc<Modules>) -> Self {
        Self {
            flags: self.flags,
            available_chunk_groups: self.available_chunk_groups,
            entry_group: Some(entry_group),
        }
    }

    pub fn entry_group(&self) -> Option<ResolvedVc<Modules>> {
        self.entry_group
    }

    /// Reduces the availability to the canonical set that always produces the same chunks for the
    /// async chunk group of `module` (and everything chunked from it). Use it for the availability
    /// an async loader is created with, so parents that make the same modules available share one
    /// async loader instead of each creating its own. The entry group is dropped unless chunking
    /// reaches a collecting module. See
    /// [`crate::module_graph::chunk_group_info::AsyncLoaderRelevantChunkGroups::canonicalize`].
    ///
    /// An [`crate::module::ActivatableModule`] can gain references later, so its async loader
    /// keeps the availability as is, and so does every module without an entry (see
    /// [`AsyncLoaderRelevantChunkGroupsMap`]). When the chunking of `module` reaches an
    /// activatable module, the result is only a subset of `self` and keeps the entry group.
    ///
    /// Not a `turbo_tasks::function`, to avoid a task per parent availability and module. It reads
    /// a single entry of the keyed [`AsyncLoaderRelevantChunkGroupsMap`] cell, and equal results
    /// share one cell through [`AvailableChunkGroups::from_chunk_groups`].
    pub async fn canonicalize_for_async_loader(
        self,
        module_graph: ResolvedVc<ModuleGraph>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Self> {
        self.canonicalize_for_async_loader_with(
            module_graph,
            module_graph
                .chunk_group_info()
                .async_loader_relevant_chunk_groups(),
            module,
        )
        .await
    }

    /// [`AvailabilityInfo::canonicalize_for_async_loader`] with the relevant chunk groups of
    /// `module_graph` passed in.
    pub(crate) async fn canonicalize_for_async_loader_with(
        self,
        module_graph: ResolvedVc<ModuleGraph>,
        relevant_chunk_groups: Vc<AsyncLoaderRelevantChunkGroupsMap>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Self> {
        let Some(relevant) = relevant_chunk_groups.get(&module).await? else {
            return Ok(self);
        };
        let available_chunk_groups = match self.available_chunk_groups {
            Some(available_chunk_groups) => {
                let available =
                    available_chunk_group_indices(available_chunk_groups, module_graph).await?;
                let canonical = relevant.canonicalize(&available);
                if canonical.is_zero() {
                    None
                } else {
                    // The set becomes a task input, so pass it by chunk group identity rather than
                    // by index: indices shift when chunk groups are added earlier in the order.
                    // The set operations in `canonicalize` can leave leading and trailing zero
                    // blocks, which would make equal sets distinct task inputs.
                    let mut canonical = canonical;
                    canonical.shrink_to_fit();
                    let members = chunk_group_ident_set_of_indices(*module_graph, canonical)
                        .owned()
                        .await?;
                    Some(
                        AvailableChunkGroups::from_chunk_groups(members)
                            .to_resolved()
                            .await?,
                    )
                }
            }
            None => None,
        };
        Ok(Self {
            flags: self.flags,
            available_chunk_groups,
            entry_group: if relevant.needs_entry_group() {
                self.entry_group
            } else {
                None
            },
        })
    }

    /// The availability for the async loader of `module` that is the same from every parent: the
    /// chunk groups that are loaded on every path to the async chunk group of `module` (see
    /// [`crate::module_graph::chunk_group_info::AsyncLoaderRelevantChunkGroups::guaranteed_chunk_groups`]),
    /// with the flags of `self`. `None` when that isn't known for `module`, and when chunking
    /// reads the entry group, which differs between parents;
    /// [`AvailabilityInfo::canonicalize_for_async_loader`] applies then.
    pub async fn guaranteed_for_async_loader(
        self,
        module_graph: ResolvedVc<ModuleGraph>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Option<Self>> {
        let relevant_chunk_groups = module_graph
            .chunk_group_info()
            .async_loader_relevant_chunk_groups();
        let Some(relevant) = relevant_chunk_groups.get(&module).await? else {
            return Ok(None);
        };
        let Some(guaranteed) = &relevant.guaranteed_chunk_groups else {
            return Ok(None);
        };
        if relevant.needs_entry_group() {
            return Ok(None);
        }
        let available_chunk_groups = if guaranteed.is_zero() {
            None
        } else {
            let mut guaranteed = guaranteed.clone();
            guaranteed.shrink_to_fit();
            Some(
                AvailableChunkGroups::from_chunk_groups(*module_graph, guaranteed)
                    .to_resolved()
                    .await?,
            )
        };
        Ok(Some(Self {
            flags: self.flags,
            available_chunk_groups,
            entry_group: None,
        }))
    }

    /// Like [`AvailabilityInfo::ident`], but identifies the available modules instead of the
    /// available chunk groups. See [`AvailableChunkGroups::modules_hash`].
    pub async fn modules_ident(&self) -> Result<Option<RcStr>> {
        let ident = if let Some(available_chunk_groups) = self.available_chunk_groups {
            Some(
                available_chunk_groups
                    .modules_hash()
                    .await?
                    .to_string()
                    .into(),
            )
        } else {
            None
        };
        Ok(self.with_async_cycle_marker(ident))
    }

    pub async fn ident(&self) -> Result<Option<RcStr>> {
        let ident = if let Some(available_chunk_groups) = self.available_chunk_groups {
            Some(available_chunk_groups.hash().await?.to_string().into())
        } else {
            None
        };
        Ok(self.with_async_cycle_marker(ident))
    }

    /// Distinguishes the ident of the inner variant of an async chunk group in a cycle from the
    /// outer variant.
    fn with_async_cycle_marker(&self, ident: Option<RcStr>) -> Option<RcStr> {
        if !self.is_in_async_cycle() {
            return ident;
        }
        Some(match ident {
            Some(ident) => format!("{ident} async cycle").into(),
            None => "async cycle".into(),
        })
    }
}
