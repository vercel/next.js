use anyhow::Result;
use turbo_rcstr::rcstr;
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::FileSystem;
use turbopack_core::{
    context::AssetContext,
    environment::ChunkLoading,
    file_source::FileSource,
    reference_type::{InnerAssets, ReferenceType},
    source::Source,
};

use crate::{
    embed,
    loader::{compiling_loader_source, instantiating_loader_source},
    raw::RawWebAssemblyModuleAsset,
    source::{WebAssemblySource, WebAssemblySourceType},
};

/// The generated ES module for a WebAssembly source: it loads the WebAssembly file and
/// instantiates it, re-exporting its exports, or with a `?module` query only compiles it and
/// exports the `WebAssembly.Module`.
///
/// The loader source keeps the path of the WebAssembly file, so it must be processed as an ES
/// module directly: processing it through the module rules would match the WebAssembly rule again.
/// Keeping the path makes path-based lookups, such as `sideEffects` in `package.json`, see the
/// WebAssembly file.
#[turbo_tasks::value]
pub struct WebAssemblyLoader {
    pub source: ResolvedVc<Box<dyn Source>>,
    /// The `WASM_PATH` and `WASM_HELPER` modules imported by the loader.
    pub inner_assets: ResolvedVc<InnerAssets>,
}

#[turbo_tasks::function]
pub async fn wasm_loader(
    source: ResolvedVc<Box<dyn Source>>,
    source_ty: WebAssemblySourceType,
    asset_context: ResolvedVc<Box<dyn AssetContext>>,
) -> Result<Vc<WebAssemblyLoader>> {
    let source = WebAssemblySource::new(*source, source_ty)
        .to_resolved()
        .await?;
    let query = &source.ident().await?.query;

    let chunk_loading = asset_context
        .compile_time_info()
        .environment()
        .chunk_loading()
        .await?;

    let is_edge = matches!(*chunk_loading, ChunkLoading::Edge);

    let loader_source = if query == "?module" {
        compiling_loader_source(*source, is_edge)
    } else {
        instantiating_loader_source(*source, is_edge)
    };

    let helper_path = match *chunk_loading {
        ChunkLoading::Edge => rcstr!("edge/loadWasm.ts"),
        ChunkLoading::NodeJs => rcstr!("node/loadWasm.ts"),
        ChunkLoading::Dom => rcstr!("browser/loadWasm.ts"),
        ChunkLoading::SingleChunk => unreachable!(
            "Environment::chunk_loading never returns SingleChunk; single-chunk WASM is rejected \
             in RawWebAssemblyModuleAsset::chunk_item_content"
        ),
    };

    let helper = asset_context
        .process(
            Vc::upcast(FileSource::new(
                embed::embed_fs().root().await?.join(&helper_path)?,
            )),
            /*
               TODO (@sampoder): ideally, we would have some sort of hint
               here that suggests whether we are using `compileModule()` or
               `instantiate()` to avoid loading the other unused function.
            */
            ReferenceType::Runtime,
        )
        .module()
        .to_resolved()
        .await?;

    let raw = RawWebAssemblyModuleAsset::new(*source, *asset_context)
        .to_resolved()
        .await?;

    Ok(WebAssemblyLoader {
        source: loader_source.to_resolved().await?,
        inner_assets: ResolvedVc::cell(
            [
                (rcstr!("WASM_PATH"), ResolvedVc::upcast(raw)),
                (rcstr!("WASM_HELPER"), helper),
            ]
            .into(),
        ),
    }
    .cell())
}
