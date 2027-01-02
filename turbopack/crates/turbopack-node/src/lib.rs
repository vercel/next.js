#![feature(min_specialization)]
#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

use anyhow::Result;
use rustc_hash::FxHashMap;
use turbo_tasks::{ResolvedVc, TryFlatJoinIterExt, Vc};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack_core::{
    asset::{Asset, AssetContent},
    output::{ExpandOutputAssetsInput, OutputAsset, OutputAssets, expand_output_assets},
    source_map::{GenerateSourceMap, SourceMapType},
    virtual_output::VirtualOutputAsset,
};

mod backend;
pub mod debug;
pub mod embed_js;
pub mod evaluate;
pub mod execution_context;
mod format;
// Only used by the pools, which reap their idle workers.
#[cfg(any(
    all(feature = "process_pool", not(target_family = "wasm")),
    feature = "worker_pool"
))]
mod idle_heap_queue;
// Only used by the pools, which reap their idle workers.
#[cfg(any(
    all(feature = "process_pool", not(target_family = "wasm")),
    feature = "worker_pool"
))]
mod idle_timeout;
// Only used by the pools.
mod pool_stats;
#[cfg(any(
    all(feature = "process_pool", not(target_family = "wasm")),
    feature = "worker_pool"
))]
mod worker_permits;
// The child-process pool needs native process and IPC APIs (`tokio::process`, and a Unix socketpair
// or a Windows named pipe), which don't exist on wasm, so `process_pool` is inert there and
// `worker_pool` is the only available backend.
#[cfg(all(feature = "process_pool", not(target_family = "wasm")))]
mod process_pool;
mod source_map;
pub mod transforms;
#[cfg(feature = "worker_pool")]
mod worker_pool;
// Has no N-API dependency, so it's also tested without the `worker_pool` feature.
#[cfg(any(
    feature = "worker_pool",
    all(test, feature = "process_pool", not(target_family = "wasm"))
))]
#[cfg_attr(not(feature = "worker_pool"), allow(dead_code))]
mod worker_pool_state;
// Has no N-API dependency, so it's also tested without the `worker_pool` feature.
#[cfg(any(
    feature = "worker_pool",
    all(test, feature = "process_pool", not(target_family = "wasm"))
))]
#[cfg_attr(not(feature = "worker_pool"), allow(dead_code))]
mod worker_creation;
// Has no N-API dependency, so it's also tested without the `worker_pool` feature.
#[cfg(any(
    feature = "worker_pool",
    all(test, feature = "process_pool", not(target_family = "wasm"))
))]
#[cfg_attr(not(feature = "worker_pool"), allow(dead_code))]
mod worker_channels;
// Has no N-API dependency, so it's also tested without the `worker_pool` feature.
#[cfg(any(
    feature = "worker_pool",
    all(test, feature = "process_pool", not(target_family = "wasm"))
))]
#[cfg_attr(not(feature = "worker_pool"), allow(dead_code))]
mod task_channels;
// Has no N-API dependency, so it's also tested without the `worker_pool` feature.
#[cfg(any(
    feature = "worker_pool",
    all(test, feature = "process_pool", not(target_family = "wasm"))
))]
#[cfg_attr(not(feature = "worker_pool"), allow(dead_code))]
mod ids;

pub use crate::backend::NodePoolOptions;

#[cfg(all(feature = "process_pool", not(target_family = "wasm")))]
pub fn child_process_backend(pool_options: NodePoolOptions) -> Vc<Box<dyn backend::NodeBackend>> {
    Vc::upcast(process_pool::ChildProcessesBackend { pool_options }.cell())
}
#[cfg(feature = "worker_pool")]
pub fn worker_threads_backend(pool_options: NodePoolOptions) -> Vc<Box<dyn backend::NodeBackend>> {
    Vc::upcast(worker_pool::WorkerThreadsBackend { pool_options }.cell())
}

#[turbo_tasks::function]
async fn emit(
    intermediate_asset: Vc<Box<dyn OutputAsset>>,
    intermediate_output_path: FileSystemPath,
) -> Result<()> {
    for asset in internal_assets(intermediate_asset, intermediate_output_path).await? {
        let _ = asset
            .content()
            .write(asset.path().owned().await?)
            .to_resolved()
            .await?;
    }
    Ok(())
}

/// Extracts the subgraph of "internal" assets (assets within the passes
/// directory). Also lists all boundary assets that are not part of the
/// "internal" subgraph.
#[turbo_tasks::function]
async fn internal_assets(
    intermediate_asset: ResolvedVc<Box<dyn OutputAsset>>,
    intermediate_output_path: FileSystemPath,
) -> Result<Vc<OutputAssets>> {
    let all_assets = expand_output_assets(
        std::iter::once(ExpandOutputAssetsInput::Asset(intermediate_asset)),
        true,
    )
    .await?;
    let internal_assets = all_assets
        .into_iter()
        .map(async |asset| {
            let path = asset.path().await?;
            if path.is_inside_ref(&intermediate_output_path) {
                Ok(Some(asset))
            } else {
                Ok(None)
            }
        })
        .try_flat_join()
        .await?;
    Ok(Vc::cell(internal_assets))
}

#[turbo_tasks::value(transparent)]
struct AssetsForSourceMapping(
    FxHashMap<String, (ResolvedVc<Box<dyn GenerateSourceMap>>, SourceMapType)>,
);

/// Extracts a map of "internal" assets ([`internal_assets`]) which implement
/// the [GenerateSourceMap] trait.
#[turbo_tasks::function]
async fn internal_assets_for_source_mapping(
    intermediate_asset: Vc<Box<dyn OutputAsset>>,
    intermediate_output_path: FileSystemPath,
    source_map_type: Option<SourceMapType>,
) -> Result<Vc<AssetsForSourceMapping>> {
    let Some(source_map_type) = source_map_type else {
        return Ok(Vc::cell(FxHashMap::default()));
    };
    let internal_assets =
        internal_assets(intermediate_asset, intermediate_output_path.clone()).await?;
    let intermediate_output_path = intermediate_output_path.clone();
    let mut internal_assets_for_source_mapping = FxHashMap::default();
    for asset in internal_assets.iter() {
        if let Some(generate_source_map) =
            ResolvedVc::try_sidecast::<Box<dyn GenerateSourceMap>>(*asset)
            && let Some(path) = intermediate_output_path.get_path_to(&*asset.path().await?)
        {
            internal_assets_for_source_mapping
                .insert(path.to_string(), (generate_source_map, source_map_type));
        }
    }
    Ok(Vc::cell(internal_assets_for_source_mapping))
}

/// Emit a basic package.json that sets the type of the package to commonjs.
/// Currently code generated for Node is CommonJS, while authored code may be
/// ESM, for example.
fn emit_package_json(dir: FileSystemPath) -> Result<Vc<()>> {
    Ok(emit(
        Vc::upcast(VirtualOutputAsset::new(
            dir.join("package.json")?,
            AssetContent::file(FileContent::Content(File::from("{\"type\": \"commonjs\"}")).cell()),
        )),
        dir,
    ))
}
