//! Checks that the order of the items of a batch group doesn't change the order of CSS.
//!
//! `compute_module_batches` puts the items of a batch group into a canonical order (sorted by
//! ident) rather than the order in which they were discovered. A batch group can contain style
//! (CSS) and ecmascript items, and the order of CSS is semantic (cascade). The order of the chunk
//! items in a chunk comes from the traversal of its chunk group, the batch group only serves as a
//! lookup. This test builds a batch group that holds CSS and JS, whose canonical order differs from
//! the import order, and checks that the CSS chunks still follow the import order.
//!
//! Fixture (`tests/batch_group_css_order`), two entries (chunk groups):
//! - `a.js` imports `shared-z.css`, `shared-a.css`, `shared-m.js`
//! - `b.js` imports `shared-z.css`, `b-only.js`, `shared-a.css`, `shared-m.js`
//!
//! The shared modules (`shared-z.css`, `shared-a.css` and `shared-m.js`) are used by the same
//! chunk groups, so they form one batch group, which is discovered in import order.

#![cfg(test)]

mod util;

use anyhow::{Context, Result, bail};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{TryJoinIterExt, TurboTasks, Vc};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{DiskFileSystem, FileContent, FileSystem};
use turbo_unix_path::sys_to_unix;
use turbopack::{ModuleAssetContext, module_options::ModuleOptionsContext};
use turbopack_browser::BrowserChunkingContext;
use turbopack_core::{
    asset::Asset,
    chunk::{
        ChunkItemBatchGroup, ChunkingConfig, ChunkingContext, ChunkingContextExt,
        availability_info::AvailabilityInfo,
    },
    compile_time_info::CompileTimeInfo,
    context::AssetContext,
    environment::{BrowserEnvironment, Environment, ExecutionEnvironment},
    file_source::FileSource,
    ident::Layer,
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
        module_batch::{ChunkableModuleBatchGroup, ModuleOrBatch},
    },
    output::OutputAsset,
    reference_type::{EntryReferenceSubType, ReferenceType},
};
use turbopack_css::chunk::CssChunkType;
use turbopack_ecmascript::chunk::EcmascriptChunkType;
use turbopack_ecmascript_runtime::RuntimeType;
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;

use crate::util::REPO_ROOT;

const FIXTURE: &str = "turbopack/crates/turbopack-tests/tests/batch_group_css_order";

#[turbo_tasks::value]
struct Observed {
    /// The items of the batch group that contains `shared-z.css`, each as the file names of its
    /// modules.
    batch_group_items: Vec<Vec<RcStr>>,
    /// The number of chunk types the batch group's items have.
    batch_group_chunk_types: usize,
    /// For each entry, the CSS of its chunk group, concatenated in chunk order.
    css: Vec<(RcStr, String)>,
}

async fn file_name(module: Vc<Box<dyn Module>>) -> Result<RcStr> {
    Ok(module.ident().await?.path.file_name().into())
}

#[turbo_tasks::function(operation, root)]
async fn observe_operation(production: bool) -> Result<Vc<Observed>> {
    let project_fs = DiskFileSystem::new(rcstr!("project"), Vc::cell(REPO_ROOT.clone()));
    let project_root = project_fs.root().owned().await?;
    let fixture = project_root.join(&RcStr::from(sys_to_unix(FIXTURE)))?;
    let output = fixture.join("output")?;

    let env = Environment::new(ExecutionEnvironment::Browser(
        BrowserEnvironment {
            dom: true,
            web_worker: false,
            service_worker: false,
            browserslist_query: rcstr!("Chrome 100"),
        }
        .resolved_cell(),
    ))
    .to_resolved()
    .await?;
    let asset_context: Vc<Box<dyn AssetContext>> = Vc::upcast(ModuleAssetContext::new(
        Default::default(),
        CompileTimeInfo::builder(env).cell().await?,
        ModuleOptionsContext {
            environment: Some(env),
            ..Default::default()
        }
        .cell(),
        ResolveOptionsContext::default().cell(),
        Layer::new(rcstr!("test")),
    ));

    let entry_names = [rcstr!("a.js"), rcstr!("b.js")];
    let entries = entry_names
        .iter()
        .map(async |name| {
            asset_context
                .process(
                    Vc::upcast(FileSource::new(fixture.join(name)?)),
                    ReferenceType::Entry(EntryReferenceSubType::default()),
                )
                .module()
                .to_resolved()
                .await
        })
        .try_join()
        .await?;

    let graph = SingleModuleGraph::new_with_entries(
        GraphEntries::from_chunk_groups(
            entries
                .iter()
                .map(|&entry| ChunkGroupEntry::Entry {
                    modules: vec![entry],
                    heuristics: EntryHeuristics::default(),
                })
                .collect(),
        )
        .resolved_cell(),
        ModuleGraphOptions::default(),
    );
    let module_graph = ModuleGraph::from_graphs(vec![graph], None).connect();

    let mut builder = BrowserChunkingContext::builder(
        project_root.clone(),
        fixture.clone(),
        rcstr!("../../../../.."),
        fixture.clone(),
        output.clone(),
        output.clone(),
        env,
        if production {
            RuntimeType::Production
        } else {
            RuntimeType::Development
        },
    );
    if production {
        builder = builder
            .chunking_config(
                Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                ChunkingConfig::default(),
            )
            .chunking_config(
                Vc::<CssChunkType>::default().to_resolved().await?,
                ChunkingConfig::default(),
            );
    }
    let chunking_context: Vc<Box<dyn ChunkingContext>> = Vc::upcast(builder.build());

    // The batch group that contains `shared-z.css`.
    let mut shared_z = None;
    for module in module_graph.await?.iter_nodes() {
        if file_name(*module).await? == "shared-z.css" {
            shared_z = Some(module);
        }
    }
    let shared_z = shared_z.context("the graph has no shared-z.css")?;
    let batches = module_graph
        .module_batches(chunking_context.batching_config())
        .await?;
    let batch_group = batches
        .get_batch_group(&ModuleOrBatch::Module(shared_z))
        .context("shared-z.css is in no batch group")?;
    let batch_group_items = batch_group
        .await?
        .items
        .iter()
        .map(async |item| {
            Ok(match *item {
                ModuleOrBatch::Module(module) => vec![file_name(*module).await?],
                ModuleOrBatch::Batch(batch) => {
                    batch
                        .await?
                        .modules
                        .iter()
                        .map(|&module| file_name(Vc::upcast(*module)))
                        .try_join()
                        .await?
                }
                ModuleOrBatch::None(_) => vec![],
            })
        })
        .try_join()
        .await?;
    let batch_group_chunk_types = ChunkItemBatchGroup::from_module_batch_group(
        ChunkableModuleBatchGroup::from_module_batch_group(*batch_group),
        module_graph,
        chunking_context,
    )
    .split_by_chunk_type()
    .await?
    .len();

    // The CSS of each chunk group.
    let css = entry_names
        .iter()
        .zip(&entries)
        .map(async |(name, &entry)| {
            let assets = chunking_context
                .chunk_group_assets(
                    entry.ident(),
                    ChunkGroupKey::Entry(vec![entry]),
                    module_graph,
                    AvailabilityInfo::root(),
                )
                .await?
                .assets
                .await?;
            let mut css = String::new();
            for asset in assets.iter() {
                if asset.path().await?.extension() != Some("css") {
                    continue;
                }
                let FileContent::Content(file) = &*asset.content().file_content().await? else {
                    bail!("a CSS chunk has no content");
                };
                css.push_str(&file.content().to_str()?);
            }
            Ok((name.clone(), css))
        })
        .try_join()
        .await?;

    Ok(Observed {
        batch_group_items,
        batch_group_chunk_types,
        css,
    }
    .cell())
}

/// The position of the CSS of the module `name` in `css`, found by the comment that precedes it.
fn position(css: &str, name: &str, entry: &str) -> usize {
    css.find(&format!("/{name} ["))
        .unwrap_or_else(|| panic!("the CSS of {entry} doesn't contain {name}:\n{css}"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn batch_group_order_does_not_change_css_order_development() -> Result<()> {
    check(false).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn batch_group_order_does_not_change_css_order_production() -> Result<()> {
    check(true).await
}

/// Development chunking (`production == false`) or production chunking, which chunks CSS by style
/// groups.
async fn check(production: bool) -> Result<()> {
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            storage_mode: None,
            dependency_tracking: false,
            ..Default::default()
        },
        noop_backing_storage(),
    ));
    let observed = tt
        .run_once(async move {
            observe_operation(production)
                .read_strongly_consistent()
                .await
        })
        .await?;

    // The batch group holds CSS and ecmascript items...
    assert_eq!(
        observed.batch_group_chunk_types, 2,
        "the batch group must have CSS and ecmascript items, but has {:?}",
        observed.batch_group_items
    );
    // ...in the canonical order (by ident), which is not the import order (`shared-z.css` is
    // imported first).
    assert_eq!(
        observed.batch_group_items,
        vec![
            vec![rcstr!("shared-a.css")],
            vec![rcstr!("shared-m.js")],
            vec![rcstr!("shared-z.css")],
        ],
        "the items of the batch group must be sorted by ident"
    );

    // The CSS still follows the import order: `shared-a.css` comes after (and therefore wins
    // over) `shared-z.css` in both chunk groups.
    for (entry, css) in &observed.css {
        assert!(
            position(css, "shared-z.css", entry) < position(css, "shared-a.css", entry),
            "in the CSS of {entry}, shared-z.css must come before shared-a.css:\n{css}"
        );
    }
    Ok(())
}
