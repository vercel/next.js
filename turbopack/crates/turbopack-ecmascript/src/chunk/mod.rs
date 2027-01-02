pub(crate) mod batch;
pub(crate) mod chunk_type;
pub(crate) mod code_module_ids_and_paths;
pub(crate) mod content;
pub(crate) mod content_entry;
pub(crate) mod data;
#[cfg(test)]
mod factory_content_tests;
pub(crate) mod factory_group;
pub(crate) mod item;
pub(crate) mod placeable;

use std::fmt::Write;

use anyhow::Result;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, ValueToString, Vc};
use turbo_tasks_fs::FileSystem;
use turbopack_core::{
    chunk::{Chunk, ChunkItem, ChunkItems, ChunkingContext, Chunks, ModuleIds},
    ident::AssetIdent,
    introspect::{
        Introspectable, IntrospectableChildren, module::IntrospectableModule,
        utils::children_from_output_assets,
    },
    output::{OutputAssetsReference, OutputAssetsWithReferenced},
    server_fs::ServerFileSystem,
};

pub use self::{
    batch::{
        EcmascriptChunkBatchWithAsyncInfo, EcmascriptChunkItemBatchGroup,
        EcmascriptChunkItemOrBatchWithAsyncInfo,
    },
    chunk_type::EcmascriptChunkType,
    code_module_ids_and_paths::{
        BatchGroupCodeModuleIdsAndPaths, CodeModuleIdAndPath, CodeModuleIdsAndPaths,
        batch_group_code_module_ids_and_paths, item_code_module_ids_and_paths,
        minified_module_factory,
    },
    content::{EcmascriptChunkContent, chunk_item_minify_options},
    content_entry::{EcmascriptChunkContentEntries, EcmascriptChunkContentEntry},
    data::EcmascriptChunkData,
    factory_group::{
        StrictFactoryMode, strict_chunk_wrapper, strict_factory_mode, write_module_factories,
    },
    item::{
        EcmascriptChunkItem, EcmascriptChunkItemCode, EcmascriptChunkItemContent,
        EcmascriptChunkItemExt, EcmascriptChunkItemOptions, EcmascriptChunkItemWithAsyncInfo,
        ecmascript_chunk_item,
    },
    placeable::{
        CjsExportThisInfo, CjsStaticExports, EcmascriptChunkPlaceable, EcmascriptExports,
        OptionCjsExportThisInfo,
    },
};

#[turbo_tasks::value]
pub struct EcmascriptChunk {
    pub chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    pub content: ResolvedVc<EcmascriptChunkContent>,
    pub component_chunks: Box<[ResolvedVc<Box<dyn Chunk>>]>,
}

#[turbo_tasks::value_impl]
impl EcmascriptChunk {
    #[turbo_tasks::function]
    pub fn new(
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        content: ResolvedVc<EcmascriptChunkContent>,
        component_chunks: Box<[ResolvedVc<Box<dyn Chunk>>]>,
    ) -> Vc<Self> {
        EcmascriptChunk {
            chunking_context,
            content,
            component_chunks,
        }
        .cell()
    }

    #[turbo_tasks::function]
    pub fn component_chunks(&self) -> Vc<Chunks> {
        Vc::cell(self.component_chunks.to_vec())
    }

    #[turbo_tasks::function]
    pub fn entry_ids(self: Vc<Self>) -> Vc<ModuleIds> {
        // TODO return something useful
        Vc::cell(Default::default())
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for EcmascriptChunk {
    #[turbo_tasks::function]
    async fn references(&self) -> Result<Vc<OutputAssetsWithReferenced>> {
        let content = self.content.await?;
        let references = content
            .chunk_items
            .iter()
            .map(async |with_info| {
                let r = with_info.references().await?;
                Ok((
                    r.assets.await?,
                    r.referenced_assets.await?,
                    r.references.await?,
                ))
            })
            .try_join()
            .await?;
        Ok(OutputAssetsWithReferenced {
            assets: ResolvedVc::cell(
                references
                    .iter()
                    .flat_map(|(assets, _, _)| assets.into_iter().copied())
                    .collect(),
            ),
            referenced_assets: ResolvedVc::cell(
                references
                    .iter()
                    .flat_map(|(_, referenced_assets, _)| referenced_assets.into_iter().copied())
                    .collect(),
            ),
            references: ResolvedVc::cell(
                references
                    .iter()
                    .flat_map(|(_, _, references)| references.into_iter().copied())
                    .collect(),
            ),
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl Chunk for EcmascriptChunk {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let chunk_items = &*self.content.included_chunk_items().await?;
        let mut common_path = if let Some(chunk_item) = chunk_items.first() {
            let path = chunk_item.asset_ident().await?.path.clone();
            Some(path)
        } else {
            None
        };

        // The included chunk items describe the chunk uniquely
        for &chunk_item in chunk_items.iter() {
            if let Some(common_path_ref) = common_path.as_mut() {
                let path = &chunk_item.asset_ident().await?.path;
                while !path.is_inside_or_equal_ref(common_path_ref) {
                    let parent = common_path_ref.parent();
                    if parent == *common_path_ref {
                        common_path = None;
                        break;
                    }
                    *common_path_ref = parent;
                }
            }
        }

        let assets = chunk_items
            .iter()
            .map(async |&chunk_item| {
                Ok((
                    rcstr!("chunk item"),
                    chunk_item.content_ident().to_resolved().await?,
                ))
            })
            .try_join()
            .await?;

        let path = if let Some(common_path) = common_path {
            common_path
        } else {
            ServerFileSystem::new().root().owned().await?
        };
        let mut ident = AssetIdent::from_path(path);
        ident.assets.extend(assets);

        Ok(ident.into_vc())
    }

    #[turbo_tasks::function]
    fn chunking_context(&self) -> Vc<Box<dyn ChunkingContext>> {
        *self.chunking_context
    }

    #[turbo_tasks::function]
    fn chunk_items(&self) -> Vc<ChunkItems> {
        self.content.included_chunk_items()
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunk {
    #[turbo_tasks::function]
    pub fn chunk_content(&self) -> Vc<EcmascriptChunkContent> {
        *self.content
    }
}

#[turbo_tasks::value_impl]
impl Introspectable for EcmascriptChunk {
    #[turbo_tasks::function]
    fn ty(&self) -> Vc<RcStr> {
        Vc::cell(rcstr!("ecmascript chunk"))
    }

    #[turbo_tasks::function]
    fn title(self: Vc<Self>) -> Vc<RcStr> {
        self.ident().to_string()
    }

    #[turbo_tasks::function]
    async fn details(&self) -> Result<Vc<RcStr>> {
        let mut details = String::new();
        details += "Chunk items:\n\n";
        for chunk_item in self.content.included_chunk_items().await? {
            writeln!(details, "- {}", chunk_item.asset_ident().to_string().await?)?;
        }
        Ok(Vc::cell(details.into()))
    }

    #[turbo_tasks::function]
    async fn children(self: Vc<Self>) -> Result<Vc<IntrospectableChildren>> {
        let mut children = children_from_output_assets(self.references())
            .owned()
            .await?;
        for chunk_item in self.await?.content.included_chunk_items().await? {
            children.insert((
                rcstr!("module"),
                IntrospectableModule::new(chunk_item.module())
                    .to_resolved()
                    .await?,
            ));
        }
        Ok(Vc::cell(children))
    }
}
