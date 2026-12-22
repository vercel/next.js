use std::fmt::Debug;

use anyhow::Result;
use bincode::{Decode, Encode};
use serde::{Deserialize, Serialize};
use turbo_bitset::Bitset;
use turbo_rcstr::RcStr;
use turbo_tasks::{ReadRef, ResolvedVc, TryJoinIterExt, Vc};

use crate::{
    chunk::ChunkableModule, module::Module, module_graph::chunk_group_info::ChunkGroupIdentSet,
};

#[turbo_tasks::task_input]
#[derive(Debug, Copy, Clone, Hash, PartialEq, Eq, Serialize, Deserialize, Encode, Decode)]
pub enum ModuleOrBatch {
    Module(ResolvedVc<Box<dyn Module>>),
    Batch(ResolvedVc<ModuleBatch>),
    None(usize),
}

impl ModuleOrBatch {
    pub async fn ident_strings(self) -> Result<IdentStrings> {
        Ok(match self {
            ModuleOrBatch::Module(module) => {
                IdentStrings::Single(module.ident_string().owned().await?)
            }
            ModuleOrBatch::Batch(batch) => IdentStrings::Multiple(batch.ident_strings().await?),
            ModuleOrBatch::None(_) => IdentStrings::None,
        })
    }
}

#[turbo_tasks::task_input]
#[derive(Debug, Copy, Clone, Hash, PartialEq, Eq, Encode, Decode)]
pub enum ChunkableModuleOrBatch {
    Module(ResolvedVc<Box<dyn ChunkableModule>>),
    Batch(ResolvedVc<ModuleBatch>),
    None(usize),
}

impl ChunkableModuleOrBatch {
    pub fn from_module_or_batch(module_or_batch: ModuleOrBatch) -> Option<Self> {
        match module_or_batch {
            ModuleOrBatch::Module(module) => ResolvedVc::try_downcast(module).map(Self::Module),
            ModuleOrBatch::Batch(batch) => Some(Self::Batch(batch)),
            ModuleOrBatch::None(i) => Some(Self::None(i)),
        }
    }

    pub async fn ident_strings(self) -> Result<IdentStrings> {
        Ok(match self {
            ChunkableModuleOrBatch::Module(module) => {
                IdentStrings::Single(module.ident_string().owned().await?)
            }
            ChunkableModuleOrBatch::Batch(batch) => {
                IdentStrings::Multiple(batch.ident_strings().await?)
            }
            ChunkableModuleOrBatch::None(_) => IdentStrings::None,
        })
    }
}

impl From<ChunkableModuleOrBatch> for ModuleOrBatch {
    fn from(chunkable_module_or_batch: ChunkableModuleOrBatch) -> Self {
        match chunkable_module_or_batch {
            ChunkableModuleOrBatch::Module(module) => Self::Module(ResolvedVc::upcast(module)),
            ChunkableModuleOrBatch::Batch(batch) => Self::Batch(batch),
            ChunkableModuleOrBatch::None(i) => Self::None(i),
        }
    }
}

pub enum IdentStrings {
    None,
    Single(RcStr),
    Multiple(ReadRef<Vec<RcStr>>),
}

impl Debug for IdentStrings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IdentStrings::None => write!(f, "None"),
            IdentStrings::Single(ident) => ident.fmt(f),
            IdentStrings::Multiple(idents) => idents.fmt(f),
        }
    }
}

#[turbo_tasks::value]
pub struct ModuleBatch {
    pub modules: Box<[ResolvedVc<Box<dyn ChunkableModule>>]>,
    /// The chunk groups of the batch, as indices of the current `ChunkGroupInfo`.
    pub chunk_groups: Option<Bitset>,
    /// The identity of `chunk_groups`, which the batch is keyed by. Kept so a batch can be
    /// recreated with modified modules but the same chunk groups.
    pub chunk_group_ident: Option<ChunkGroupIdentSet>,
}

#[turbo_tasks::value_impl]
impl ModuleBatch {
    /// Keyed by chunk group identity rather than an index [`Bitset`]: indices shift whenever a
    /// chunk group is added earlier in the order, which would give every batch (and everything
    /// chunked from it) a new task identity. The indices are resolved here instead.
    #[turbo_tasks::function]
    pub async fn new(
        modules: Box<[ResolvedVc<Box<dyn ChunkableModule>>]>,
        chunk_group_ident: Option<ChunkGroupIdentSet>,
    ) -> Result<Vc<Self>> {
        let chunk_groups = match &chunk_group_ident {
            Some(ident) => Some(ident.to_bitset().await?),
            None => None,
        };
        Ok(Self {
            modules,
            chunk_groups,
            chunk_group_ident,
        }
        .cell())
    }

    #[turbo_tasks::function]
    pub async fn ident_strings(&self) -> Result<Vc<Vec<RcStr>>> {
        Ok(Vc::cell(
            self.modules
                .iter()
                .map(|module| module.ident_string().owned())
                .try_join()
                .await?,
        ))
    }
}

#[turbo_tasks::value]
pub struct ModuleBatchGroup {
    pub items: Vec<ModuleOrBatch>,
    /// The chunk groups of the group, as indices of the current `ChunkGroupInfo`.
    pub chunk_groups: Bitset,
    /// The identity of `chunk_groups`, which the group is keyed by. See [`ModuleBatch::new`].
    pub chunk_group_ident: ChunkGroupIdentSet,
}

#[turbo_tasks::value_impl]
impl ModuleBatchGroup {
    /// Keyed by chunk group identity, see [`ModuleBatch::new`].
    #[turbo_tasks::function]
    pub async fn new(
        items: Vec<ModuleOrBatch>,
        chunk_group_ident: ChunkGroupIdentSet,
    ) -> Result<Vc<Self>> {
        Ok(Self {
            items,
            chunk_groups: chunk_group_ident.to_bitset().await?,
            chunk_group_ident,
        }
        .cell())
    }
}

#[turbo_tasks::value]
pub struct ChunkableModuleBatchGroup {
    pub items: Vec<ChunkableModuleOrBatch>,
    pub chunk_groups: Bitset,
}

#[turbo_tasks::value_impl]
impl ChunkableModuleBatchGroup {
    #[turbo_tasks::function]
    pub async fn from_module_batch_group(batch_group: Vc<ModuleBatchGroup>) -> Result<Vc<Self>> {
        let batch_group = batch_group.await?;
        let items = batch_group
            .items
            .iter()
            .filter_map(|batch| match *batch {
                ModuleOrBatch::Module(module) => {
                    ResolvedVc::try_downcast(module).map(ChunkableModuleOrBatch::Module)
                }
                ModuleOrBatch::Batch(batch) => Some(ChunkableModuleOrBatch::Batch(batch)),
                ModuleOrBatch::None(_) => None,
            })
            .collect();
        Ok(Self {
            items,
            chunk_groups: batch_group.chunk_groups.clone(),
        }
        .cell())
    }
}
