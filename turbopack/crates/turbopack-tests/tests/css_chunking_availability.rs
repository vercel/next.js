//! Checks how production CSS chunking (`StyleGroups`) treats CSS that a chunk group doesn't emit
//! because it is already available from the context the group is chunked in, e.g. the CSS of the
//! parent of a dynamic `import()`.
//!
//! Each case writes a small synthetic project to a temporary directory, builds a module graph with
//! one entry chunk group per entry module, and chunks every entry and, recursively, every async
//! chunk group and web worker with the availability runtime chunking passes to its loader. Every
//! case runs for the default ("loose") and the graph style-groups algorithm, and with nested async
//! availability enabled and disabled.
//!
//! The generic checks run for every case:
//! - zero duplication: every CSS module is emitted in exactly one distinct CSS asset;
//! - completeness: a chunk group context loads every CSS file its group imports (listed by hand in
//!   each case), either through its own CSS assets or through the CSS already loaded by the
//!   contexts it was chunked from;
//! - no global leak: a context's own CSS assets only contain global CSS that its group imports or
//!   that is already loaded. CSS Modules may be loaded by groups that don't import them.
//!
//! The individual cases add expectations on the number of CSS assets and on the CSS order. Some of
//! them don't involve availability, and check when global CSS may share a chunk.

#![cfg(test)]

use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use smallvec::smallvec;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, TurboTasks, Vc};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{DiskFileSystem, FileContent, FileSystem};
use turbo_unix_path::sys_to_unix;
use turbopack::{
    ModuleAssetContext,
    module_options::{EcmascriptOptionsContext, ModuleOptionsContext, TypescriptTransformOptions},
};
use turbopack_browser::BrowserChunkingContext;
use turbopack_core::{
    asset::Asset,
    chunk::{
        ChunkableModule, ChunkingConfig, ChunkingContext, availability_info::AvailabilityInfo,
    },
    compile_time_info::CompileTimeInfo,
    context::AssetContext,
    environment::{BrowserEnvironment, Environment, ExecutionEnvironment},
    file_source::FileSource,
    ident::{AssetIdent, Layer},
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        chunk_group_info::{ChunkGroup, ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
        style_groups::StyleGroupsAlgorithm,
    },
    output::OutputAsset,
    reference_type::{EntryReferenceSubType, ReferenceType},
};
use turbopack_css::chunk::CssChunkType;
use turbopack_ecmascript::chunk::EcmascriptChunkType;
use turbopack_ecmascript_runtime::RuntimeType;
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;

/// A synthetic project.
struct Case {
    name: &'static str,
    /// `(file name, content)`. Files ending in `.css` without an explicit content get a unique
    /// rule derived from their name.
    files: &'static [(&'static str, &'static str)],
    /// Entry modules, one entry chunk group each.
    entries: &'static [&'static str],
    /// Modules that are additionally registered as explicit async chunk group roots.
    async_roots: &'static [&'static str],
    /// `(chunk group, worker module)`: the web workers each chunk group starts.
    workers: &'static [(&'static str, &'static str)],
    /// The CSS files each chunk group imports, directly or through its modules. Written by hand,
    /// so that the checks don't depend on what chunking produces. Every chunk group must be
    /// listed.
    imported_css: &'static [(&'static str, &'static [&'static str])],
}

fn css(name: &str) -> String {
    let stem = name.trim_end_matches(".css").replace('.', "-");
    format!(".{stem} {{ --css-{stem}: 1; }}\n")
}

/// One chunking context of one chunk group: an entry, or an async chunk group or web worker chunked
/// with the availability of one of its loaders.
#[derive(
    Debug,
    Clone,
    PartialEq,
    Eq,
    turbo_tasks::debug::ValueDebugFormat,
    turbo_tasks::NonLocalValue,
    bincode::Encode,
    bincode::Decode,
)]
struct ObservedContext {
    /// The chain of modules that led to this context, e.g. `entry.js > child.js`.
    label: RcStr,
    /// The chunk group, e.g. `async child.js`.
    group: RcStr,
    /// The CSS assets of this context: asset path and the CSS modules in it, in order.
    own: Vec<(RcStr, Vec<RcStr>)>,
    /// The CSS modules the contexts this one was chunked from loaded, in load order.
    loaded_before: Vec<RcStr>,
}

#[turbo_tasks::value]
#[derive(Debug)]
struct Observed {
    case_index: usize,
    contexts: Vec<ObservedContext>,
}

async fn file_name(module: Vc<Box<dyn Module>>) -> Result<RcStr> {
    Ok(module.ident().await?.path.file_name().into())
}

/// The CSS assets of `assets`, each with the file names of the CSS modules it contains, in order.
async fn css_assets(
    assets: &[ResolvedVc<Box<dyn OutputAsset>>],
) -> Result<Vec<(RcStr, Vec<RcStr>)>> {
    let mut result = Vec::new();
    for asset in assets {
        let path = asset.path().await?;
        if path.extension() != Some("css") {
            continue;
        }
        let FileContent::Content(file) = &*asset.content().file_content().await? else {
            bail!("a CSS chunk has no content");
        };
        let content = file.content().to_str()?;
        result.push((path.path.clone(), css_modules_in(&content)));
    }
    Ok(result)
}

/// The file names of the CSS modules in a CSS chunk, in order, found by the comments that precede
/// the CSS of each module (`/* [project]/.../name.css [test] (css) */`).
fn css_modules_in(content: &str) -> Vec<RcStr> {
    let mut modules = Vec::new();
    for comment in content.split("/* ").skip(1) {
        let Some(ident) = comment.split(" */").next() else {
            continue;
        };
        let Some(path) = ident.split(' ').next() else {
            continue;
        };
        if let Some(name) = path.rsplit('/').next()
            && name.ends_with(".css")
        {
            modules.push(RcStr::from(name));
        }
    }
    modules
}

#[turbo_tasks::function(operation, root)]
async fn observe_operation(
    project_dir: RcStr,
    case_index: usize,
    graph_algorithm: bool,
    nested_async_availability: bool,
) -> Result<Vc<Observed>> {
    let case = &CASES[case_index];
    let project_fs = DiskFileSystem::new(rcstr!("project"), Vc::cell(project_dir));
    let project_root = project_fs.root().owned().await?;
    let output = project_root.join("output")?;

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
            ecmascript: EcmascriptOptionsContext {
                // The runtime helper that starts workers is a TypeScript module.
                enable_typescript_transform: Some(
                    TypescriptTransformOptions::default().resolved_cell(),
                ),
                ..Default::default()
            },
            ..Default::default()
        }
        .cell(),
        ResolveOptionsContext::default().cell(),
        Layer::new(rcstr!("test")),
    ));

    let module_for = async |name: &str| -> Result<ResolvedVc<Box<dyn Module>>> {
        asset_context
            .process(
                Vc::upcast(FileSource::new(project_root.join(name)?)),
                ReferenceType::Entry(EntryReferenceSubType::default()),
            )
            .module()
            .to_resolved()
            .await
    };
    let entries = case
        .entries
        .iter()
        .map(|name| module_for(name))
        .try_join()
        .await?;

    let mut chunk_group_entries = entries
        .iter()
        .map(|&entry| ChunkGroupEntry::Entry {
            modules: vec![entry],
            heuristics: EntryHeuristics::default(),
        })
        .collect::<Vec<_>>();
    if !case.async_roots.is_empty() {
        // An explicit async root must be the same module as the one the dynamic `import()`
        // resolves to, so look it up in a graph without the explicit roots first.
        let probe = SingleModuleGraph::new_with_entries(
            GraphEntries::from_chunk_groups(chunk_group_entries.clone()).resolved_cell(),
            ModuleGraphOptions::default(),
        );
        let probe = ModuleGraph::from_graphs(vec![probe], None).connect();
        for root in case.async_roots {
            let mut found = None;
            for module in probe.await?.iter_nodes() {
                if file_name(*module).await? == *root {
                    found = Some(module);
                }
            }
            let module = found.with_context(|| format!("the graph has no {root}"))?;
            chunk_group_entries.push(ChunkGroupEntry::Async(module));
        }
    }

    let graph = SingleModuleGraph::new_with_entries(
        GraphEntries::from_chunk_groups(chunk_group_entries).resolved_cell(),
        ModuleGraphOptions::default(),
    );
    let module_graph = ModuleGraph::from_graphs(vec![graph], None)
        .connect()
        .to_resolved()
        .await?;

    let css_config = ChunkingConfig {
        // The value Next.js uses for CSS. `0` would disable merging in the default algorithm.
        max_merge_chunk_size: 100_000,
        style_groups_algorithm: if graph_algorithm {
            StyleGroupsAlgorithm::graph(20_000.0, 0.1)
        } else {
            StyleGroupsAlgorithm::Default
        },
        ..Default::default()
    };
    let chunking_context: Vc<Box<dyn ChunkingContext>> = Vc::upcast(
        BrowserChunkingContext::builder(
            project_root.clone(),
            project_root.clone(),
            rcstr!("/ROOT"),
            project_root.clone(),
            output.clone(),
            output.clone(),
            env,
            RuntimeType::Production,
        )
        .nested_async_availability(nested_async_availability)
        .chunking_config(
            Vc::<EcmascriptChunkType>::default().to_resolved().await?,
            ChunkingConfig::default(),
        )
        .chunking_config(
            Vc::<CssChunkType>::default().to_resolved().await?,
            css_config,
        )
        .build(),
    );

    let ident = |name: &str| -> Result<Vc<AssetIdent>> {
        Ok(AssetIdent::from_path(project_root.join(name)?).into_vc())
    };

    let mut worker_modules = Vec::new();
    for chunk_group in module_graph.chunk_group_info().chunk_groups().await?.iter() {
        if let ChunkGroup::Worker(module) = chunk_group {
            worker_modules.push((file_name(**module).await?, *module));
        }
    }

    // Walk every context: the entries, then every async chunk group with the availability its
    // loader was created with, and every web worker. A module that is already on the path is not
    // entered again, which ends the walk for async cycles.
    struct Pending {
        key: ChunkGroupKey,
        availability: AvailabilityInfo,
        label: RcStr,
        group: RcStr,
        loaded_before: Vec<RcStr>,
        path: Vec<ResolvedVc<Box<dyn ChunkableModule>>>,
    }
    let mut pending = Vec::new();
    for (name, &entry) in case.entries.iter().zip(&entries) {
        pending.push(Pending {
            key: ChunkGroupKey::Entry(vec![entry]),
            availability: AvailabilityInfo::root(),
            label: RcStr::from(*name),
            group: format!("entry {name}").into(),
            loaded_before: Vec::new(),
            path: Vec::new(),
        });
    }
    let mut contexts = Vec::new();
    let mut groups = Vec::new();
    while let Some(Pending {
        key,
        availability,
        label,
        group,
        loaded_before,
        path,
    }) = pending.pop()
    {
        let result = chunking_context
            .chunk_group(
                ident(&label)?,
                smallvec![key.clone()],
                *module_graph,
                availability,
            )
            .await?;
        let own = css_assets(&result.assets.await?).await?;
        let mut loaded = loaded_before.clone();
        for (_, modules) in &own {
            for module in modules {
                if !loaded.contains(module) {
                    loaded.push(module.clone());
                }
            }
        }
        if !groups.iter().any(|(g, _)| *g == group) {
            groups.push((group.clone(), key));
        }
        contexts.push(ObservedContext {
            label: label.clone(),
            group: group.clone(),
            own,
            loaded_before,
        });

        for (_, name) in case.workers.iter().filter(|(from, _)| group == *from) {
            let (_, module) = worker_modules
                .iter()
                .find(|(worker, _)| worker == name)
                .with_context(|| format!("the graph has no worker {name}"))?;
            // Same as `make_chunk_group`: only a worker started inside of a worker inherits the
            // availability.
            let is_nested = availability.is_in_web_worker();
            let inherited = if is_nested {
                result.availability_info
            } else {
                AvailabilityInfo::root()
            };
            pending.push(Pending {
                key: ChunkGroupKey::Worker(*module),
                availability: inherited.in_web_worker(),
                label: format!("{label} > {name}").into(),
                group: format!("worker {name}").into(),
                loaded_before: if is_nested {
                    loaded.clone()
                } else {
                    Vec::new()
                },
                path: path.clone(),
            });
        }

        let mut children = Vec::new();
        for map in &result.async_loader_availability {
            for (&module, &availability) in map.await?.iter() {
                children.push((file_name(Vc::upcast(*module)).await?, module, availability));
            }
        }
        children.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, module, availability) in children {
            if path.contains(&module) {
                continue;
            }
            let mut path = path.clone();
            path.push(module);
            pending.push(Pending {
                key: ChunkGroupKey::Async(ResolvedVc::upcast(module)),
                availability,
                label: format!("{label} > {name}").into(),
                group: format!("async {name}").into(),
                loaded_before: loaded.clone(),
                path,
            });
        }
    }

    // Also chunk explicit async roots from the root availability, like an external caller could.
    for root in case.async_roots {
        let group: RcStr = format!("async {root}").into();
        let Some((_, key)) = groups.iter().find(|(g, _)| *g == group).cloned() else {
            bail!("the explicit async root {root} was never reached");
        };
        let result = chunking_context
            .chunk_group(
                ident(root)?,
                smallvec![key],
                *module_graph,
                AvailabilityInfo::root(),
            )
            .await?;
        contexts.push(ObservedContext {
            label: format!("(root) {root}").into(),
            group,
            own: css_assets(&result.assets.await?).await?,
            loaded_before: Vec::new(),
        });
    }

    contexts.sort_by(|a, b| a.label.cmp(&b.label));
    Ok(Observed {
        case_index,
        contexts,
    }
    .cell())
}

static CASES: &[Case] = &[
    // 0: an async child re-imports two of its parent's global stylesheets in reverse order.
    Case {
        name: "reversed",
        files: &[
            (
                "entry.js",
                "import './g1.css'\nimport './g2.css'\nimport './g3.css'\nimport \
                 './g4.css'\nimport('./child.js')\n",
            ),
            (
                "child.js",
                "import './g3.css'\nimport './g2.css'\nimport './own.css'\n",
            ),
            ("g1.css", ""),
            ("g2.css", ""),
            ("g3.css", ""),
            ("g4.css", ""),
            ("own.css", ""),
        ],
        entries: &["entry.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            ("entry entry.js", &["g1.css", "g2.css", "g3.css", "g4.css"]),
            ("async child.js", &["g3.css", "g2.css", "own.css"]),
        ],
    },
    // 1: an async target loaded by two entries; only one of them provides `s.css`.
    Case {
        name: "partial",
        files: &[
            ("a.js", "import './s.css'\nimport('./target.js')\n"),
            ("b.js", "import './b.css'\nimport('./target.js')\n"),
            ("target.js", "import './s.css'\nimport './t.css'\n"),
            ("s.css", ""),
            ("t.css", ""),
            ("b.css", ""),
        ],
        entries: &["a.js", "b.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            ("entry a.js", &["s.css"]),
            ("entry b.js", &["b.css"]),
            ("async target.js", &["s.css", "t.css"]),
        ],
    },
    // 2: a nested async chain. `m.css` is only provided by the middle async chunk group.
    Case {
        name: "nested",
        files: &[
            (
                "entry.js",
                "import './g1.css'\nimport './g2.css'\nimport('./mid.js')\n",
            ),
            ("mid.js", "import './m.css'\nimport('./leaf.js')\n"),
            (
                "leaf.js",
                "import './g1.css'\nimport './m.css'\nimport './l.css'\n",
            ),
            ("g1.css", ""),
            ("g2.css", ""),
            ("m.css", ""),
            ("l.css", ""),
        ],
        entries: &["entry.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            ("entry entry.js", &["g1.css", "g2.css"]),
            ("async mid.js", &["m.css"]),
            ("async leaf.js", &["g1.css", "m.css", "l.css"]),
        ],
    },
    // 3: two async modules that import each other.
    Case {
        name: "cycle",
        files: &[
            ("entry.js", "import './g1.css'\nimport('./x.js')\n"),
            (
                "x.js",
                "import './x.css'\nimport './g1.css'\nimport('./y.js')\n",
            ),
            (
                "y.js",
                "import './y.css'\nimport './x.css'\nimport('./x.js')\n",
            ),
            ("g1.css", ""),
            ("x.css", ""),
            ("y.css", ""),
        ],
        entries: &["entry.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            ("entry entry.js", &["g1.css"]),
            ("async x.js", &["x.css", "g1.css"]),
            ("async y.js", &["y.css", "x.css"]),
        ],
    },
    // 4: the child's order conflicts with another entry's, and none of it is available.
    Case {
        name: "conflict",
        files: &[
            ("entry.js", "import './g1.css'\nimport('./child.js')\n"),
            ("child.js", "import './g3.css'\nimport './g4.css'\n"),
            ("entry2.js", "import './g4.css'\nimport './g3.css'\n"),
            ("g1.css", ""),
            ("g3.css", ""),
            ("g4.css", ""),
        ],
        entries: &["entry.js", "entry2.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            ("entry entry.js", &["g1.css"]),
            ("async child.js", &["g3.css", "g4.css"]),
            ("entry entry2.js", &["g4.css", "g3.css"]),
        ],
    },
    // 5: the loader is reached through an inline shared reference.
    Case {
        name: "shared-edge",
        files: &[
            (
                "entry.js",
                "import './g1.css'\nimport './lib.js' with { 'turbopack-chunking-type': 'shared' \
                 }\n",
            ),
            ("lib.js", "import './l.css'\nimport('./target.js')\n"),
            ("target.js", "import './l.css'\nimport './t.css'\n"),
            ("g1.css", ""),
            ("l.css", ""),
            ("t.css", ""),
        ],
        entries: &["entry.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            // Chunking follows the shared reference inline.
            ("entry entry.js", &["g1.css", "l.css"]),
            ("async target.js", &["l.css", "t.css"]),
        ],
    },
    // 6: an async chunk group that is also an explicit graph root.
    Case {
        name: "async-root",
        files: &[
            (
                "entry.js",
                "import './g1.css'\nimport './g2.css'\nimport('./lazy.js')\n",
            ),
            ("lazy.js", "import './g1.css'\nimport './t.css'\n"),
            ("g1.css", ""),
            ("g2.css", ""),
            ("t.css", ""),
        ],
        entries: &["entry.js"],
        async_roots: &["lazy.js"],
        workers: &[],
        imported_css: &[
            ("entry entry.js", &["g1.css", "g2.css"]),
            ("async lazy.js", &["g1.css", "t.css"]),
        ],
    },
    // 7: a web worker started by an async chunk group inside of another web worker.
    Case {
        name: "nested-worker",
        files: &[
            (
                "entry.js",
                "new Worker(new URL('./outer.js', import.meta.url))\n",
            ),
            ("outer.js", "import('./mid.js')\n"),
            (
                "mid.js",
                "import './m.css'\nnew Worker(new URL('./inner.js', import.meta.url))\n",
            ),
            (
                "inner.js",
                "import './s.css'\nimport './i.css'\nimport('./leaf.js')\n",
            ),
            ("leaf.js", "import './s.css'\nimport './l.css'\n"),
            ("m.css", ""),
            ("s.css", ""),
            ("i.css", ""),
            ("l.css", ""),
        ],
        entries: &["entry.js"],
        async_roots: &[],
        workers: &[("entry entry.js", "outer.js"), ("async mid.js", "inner.js")],
        imported_css: &[
            ("entry entry.js", &[]),
            ("worker outer.js", &[]),
            ("async mid.js", &["m.css"]),
            ("worker inner.js", &["s.css", "i.css"]),
            ("async leaf.js", &["s.css", "l.css"]),
        ],
    },
    // 8: like 0, but with CSS Modules between the global stylesheets.
    Case {
        name: "css-modules",
        files: &[
            (
                "entry.js",
                "import './g1.css'\nimport './a.module.css'\nimport './g2.css'\nimport \
                 './b.module.css'\nimport('./child.js')\n",
            ),
            (
                "child.js",
                "import './b.module.css'\nimport './g2.css'\nimport './a.module.css'\nimport \
                 './own.module.css'\nimport './own.css'\n",
            ),
            ("g1.css", ""),
            ("g2.css", ""),
            ("a.module.css", ""),
            ("b.module.css", ""),
            ("own.module.css", ""),
            ("own.css", ""),
        ],
        entries: &["entry.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            (
                "entry entry.js",
                &["g1.css", "a.module.css", "g2.css", "b.module.css"],
            ),
            (
                "async child.js",
                &[
                    "b.module.css",
                    "g2.css",
                    "a.module.css",
                    "own.module.css",
                    "own.css",
                ],
            ),
        ],
    },
    // 9: `g1`-`g3` are used by the same pages, and no page loads other CSS between them. The CSS
    // of the unrelated `page3.js` doesn't constrain them.
    Case {
        name: "global-sequence",
        files: &[
            (
                "page1.js",
                "import './x.css'\nimport './g1.css'\nimport './g2.css'\nimport \
                 './g3.css'\nimport './u.css'\n",
            ),
            (
                "page2.js",
                "import './g1.css'\nimport './g2.css'\nimport './g3.css'\nimport './v.css'\n",
            ),
            (
                "page3.js",
                "import './h1.css'\nimport './h2.css'\nimport './h3.css'\n",
            ),
            ("x.css", ""),
            ("g1.css", ""),
            ("g2.css", ""),
            ("g3.css", ""),
            ("u.css", ""),
            ("v.css", ""),
            ("h1.css", ""),
            ("h2.css", ""),
            ("h3.css", ""),
        ],
        entries: &["page1.js", "page2.js", "page3.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            (
                "entry page1.js",
                &["x.css", "g1.css", "g2.css", "g3.css", "u.css"],
            ),
            ("entry page2.js", &["g1.css", "g2.css", "g3.css", "v.css"]),
            ("entry page3.js", &["h1.css", "h2.css", "h3.css"]),
        ],
    },
    // 10: `g1` and `g2` are used by the same pages, and both pages load other CSS between them.
    Case {
        name: "global-separated",
        files: &[
            (
                "page1.js",
                "import './g1.css'\nimport './x.css'\nimport './g2.css'\n",
            ),
            (
                "page2.js",
                "import './g1.css'\nimport './y.css'\nimport './g2.css'\n",
            ),
            ("g1.css", ""),
            ("g2.css", ""),
            ("x.css", ""),
            ("y.css", ""),
        ],
        entries: &["page1.js", "page2.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            ("entry page1.js", &["g1.css", "x.css", "g2.css"]),
            ("entry page2.js", &["g1.css", "y.css", "g2.css"]),
        ],
    },
    // 11: `g1` and `g2` are used by the same pages, but only `page1.js` loads `x` between them.
    Case {
        name: "global-sandwich",
        files: &[
            (
                "page1.js",
                "import './g1.css'\nimport './x.css'\nimport './g2.css'\n",
            ),
            ("page2.js", "import './g1.css'\nimport './g2.css'\n"),
            ("g1.css", ""),
            ("g2.css", ""),
            ("x.css", ""),
        ],
        entries: &["page1.js", "page2.js"],
        async_roots: &[],
        workers: &[],
        imported_css: &[
            ("entry page1.js", &["g1.css", "x.css", "g2.css"]),
            ("entry page2.js", &["g1.css", "g2.css"]),
        ],
    },
];

fn case_index(name: &str) -> usize {
    CASES
        .iter()
        .position(|case| case.name == name)
        .unwrap_or_else(|| panic!("no case {name}"))
}

/// Writes the project of `case` to a fresh temporary directory.
fn write_project(case: &Case, variant: &str) -> Result<PathBuf> {
    let dir = std::env::temp_dir().join(format!(
        "turbopack-css-chunking-availability-{}-{}-{variant}",
        std::process::id(),
        case.name
    ));
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    std::fs::create_dir_all(&dir)?;
    for (name, content) in case.files {
        let content = if content.is_empty() && name.ends_with(".css") {
            css(name)
        } else {
            content.to_string()
        };
        std::fs::write(dir.join(name), content)?;
    }
    Ok(dir)
}

async fn observe(
    case: &str,
    graph_algorithm: bool,
    nested_async_availability: bool,
) -> Result<Observed> {
    let case_index = case_index(case);
    let variant = format!(
        "{}-{}",
        if graph_algorithm { "graph" } else { "loose" },
        if nested_async_availability {
            "nested"
        } else {
            "flat"
        }
    );
    let dir = write_project(&CASES[case_index], &variant)?;
    let project_dir: RcStr = sys_to_unix(dir.to_str().context("non-UTF-8 temp dir")?)
        .into_owned()
        .into();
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
            observe_operation(
                project_dir,
                case_index,
                graph_algorithm,
                nested_async_availability,
            )
            .read_strongly_consistent()
            .await
        })
        .await?;
    let _ = std::fs::remove_dir_all(&dir);
    Ok(Observed {
        case_index,
        contexts: observed.contexts.clone(),
    })
}

impl Observed {
    fn find(&self, label: &str) -> &ObservedContext {
        self.contexts
            .iter()
            .find(|c| c.label == label)
            .unwrap_or_else(|| panic!("no context {label} in {:#?}", self.contexts))
    }

    fn imported_css(&self, group: &str) -> &'static [&'static str] {
        CASES[self.case_index]
            .imported_css
            .iter()
            .find(|(g, _)| *g == group)
            .unwrap_or_else(|| panic!("the case doesn't list the CSS of {group}"))
            .1
    }

    /// The generic checks described in the module documentation.
    fn check_invariants(&self, what: &str) {
        // Every chunk group of the case was chunked.
        for (group, _) in CASES[self.case_index].imported_css {
            assert!(
                self.contexts.iter().any(|c| c.group == *group),
                "{what}: {group} was never chunked:\n{self:#?}"
            );
        }
        // Zero duplication: a CSS module lives in exactly one distinct CSS asset, once.
        let mut asset_of = rustc_hash::FxHashMap::<RcStr, RcStr>::default();
        for context in &self.contexts {
            for (path, modules) in &context.own {
                for (i, module) in modules.iter().enumerate() {
                    assert!(
                        !modules[..i].contains(module),
                        "{what}: {path} contains {module} twice:\n{self:#?}"
                    );
                    if let Some(other) = asset_of.insert(module.clone(), path.clone()) {
                        assert_eq!(
                            other, *path,
                            "{what}: {module} is emitted in two CSS assets:\n{self:#?}"
                        );
                    }
                }
            }
        }
        for context in &self.contexts {
            let imported = self.imported_css(&context.group);
            let own = context
                .own
                .iter()
                .flat_map(|(_, modules)| modules)
                .collect::<Vec<_>>();
            // Completeness.
            for module in imported {
                assert!(
                    own.iter().any(|m| *m == module)
                        || context.loaded_before.iter().any(|m| m == module),
                    "{what}: {} doesn't load {module}:\n{self:#?}",
                    context.label
                );
            }
            // No leak of global CSS.
            for module in own {
                assert!(
                    module.ends_with(".module.css")
                        || imported.contains(&module.as_str())
                        || context.loaded_before.contains(module),
                    "{what}: {} loads {module}, which it doesn't import:\n{self:#?}",
                    context.label
                );
            }
        }
    }
}

impl ObservedContext {
    /// The CSS modules in effect for this context, in cascade order: what was loaded before,
    /// followed by the own CSS assets.
    fn cascade(&self) -> Vec<RcStr> {
        let mut result = self.loaded_before.clone();
        for (_, modules) in &self.own {
            for module in modules {
                if !result.contains(module) {
                    result.push(module.clone());
                }
            }
        }
        result
    }

    fn assert_order(&self, what: &str, order: &[&str]) {
        let cascade = self.cascade();
        let positions = order
            .iter()
            .map(|name| {
                cascade
                    .iter()
                    .position(|m| m == name)
                    .unwrap_or_else(|| panic!("{what}: {} doesn't load {name}", self.label))
            })
            .collect::<Vec<_>>();
        assert!(
            positions.windows(2).all(|w| w[0] < w[1]),
            "{what}: {} must load {order:?} in this order, but loads {cascade:?}",
            self.label
        );
    }
}

const VARIANTS: [(bool, bool); 4] = [(false, true), (true, true), (false, false), (true, false)];

fn describe(graph_algorithm: bool, nested_async_availability: bool) -> String {
    format!(
        "{} algorithm, nested async availability {}",
        if graph_algorithm { "graph" } else { "default" },
        if nested_async_availability {
            "enabled"
        } else {
            "disabled"
        }
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parent_css_is_not_split_by_an_async_child() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("reversed", graph_algorithm, nested).await?;
        observed.check_invariants(&what);

        let entry = observed.find("entry.js");
        assert_eq!(
            entry.own.len(),
            1,
            "{what}: the entry's CSS must be in one chunk:\n{entry:#?}"
        );
        entry.assert_order(&what, &["g1.css", "g2.css", "g3.css", "g4.css"]);

        let child = observed.find("entry.js > child.js");
        assert!(
            child.cascade().contains(&rcstr!("own.css")),
            "{what}: the child must still load its own CSS:\n{child:#?}"
        );
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn css_is_only_removed_when_every_parent_provides_it() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("partial", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
        observed
            .find("b.js > target.js")
            .assert_order(&what, &["s.css", "t.css"]);
        observed
            .find("a.js > target.js")
            .assert_order(&what, &["s.css", "t.css"]);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nested_async_chunk_groups() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("nested", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
        let entry = observed.find("entry.js");
        assert_eq!(
            entry.own.len(),
            1,
            "{what}: the entry's CSS must be in one chunk:\n{entry:#?}"
        );
        entry.assert_order(&what, &["g1.css", "g2.css"]);
        observed
            .find("entry.js > mid.js > leaf.js")
            .assert_order(&what, &["g1.css", "m.css", "l.css"]);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn async_cycles() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("cycle", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflicting_order_without_availability() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("conflict", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loader_behind_a_shared_reference() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("shared-edge", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn explicit_async_root() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("async-root", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
        observed
            .find("(root) lazy.js")
            .assert_order(&what, &["g1.css", "t.css"]);
    }
    Ok(())
}

/// Without nested async availability, `leaf.js` is chunked without the CSS of the inner worker
/// being available, because the worker inherits being inside of an async chunk group. So `leaf.js`
/// emits `s.css` again, and it must not share a chunk with `i.css`, which `leaf.js` doesn't import.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn web_worker_inside_an_async_chunk_group() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("nested-worker", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
        let leaf = observed.find("entry.js > outer.js > mid.js > inner.js > leaf.js");
        let own = leaf
            .own
            .iter()
            .flat_map(|(_, modules)| modules)
            .map(|module| module.as_str())
            .collect::<Vec<_>>();
        let expected: &[&str] = if nested {
            &["l.css"]
        } else {
            &["s.css", "l.css"]
        };
        assert_eq!(own, expected, "{what}: {observed:#?}");
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn css_modules_between_global_css() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("css-modules", graph_algorithm, nested).await?;
        observed.check_invariants(&what);

        let entry = observed.find("entry.js");
        assert_eq!(
            entry.own.len(),
            1,
            "{what}: the entry's CSS must be in one chunk:\n{entry:#?}"
        );
        entry.assert_order(&what, &["g1.css", "a.module.css", "g2.css", "b.module.css"]);
        // The parent's order wins, and the child's own CSS comes after it.
        observed.find("entry.js > child.js").assert_order(
            &what,
            &[
                "g1.css",
                "a.module.css",
                "g2.css",
                "b.module.css",
                "own.module.css",
                "own.css",
            ],
        );
    }
    Ok(())
}

/// Global CSS files that are used by exactly the same pages share a chunk when no page loads other
/// CSS between them.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn global_css_of_the_same_pages_shares_a_chunk() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("global-sequence", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
        for (page, together) in [
            ("page1.js", ["g1.css", "g2.css", "g3.css"]),
            ("page2.js", ["g1.css", "g2.css", "g3.css"]),
            ("page3.js", ["h1.css", "h2.css", "h3.css"]),
        ] {
            let page = observed.find(page);
            assert!(
                page.own.iter().any(|(_, modules)| *modules == together),
                "{what}: {together:?} must be in one chunk, in this order:\n{page:#?}"
            );
        }
        observed
            .find("page1.js")
            .assert_order(&what, &["x.css", "g1.css", "g2.css", "g3.css", "u.css"]);
        observed
            .find("page2.js")
            .assert_order(&what, &["g1.css", "g2.css", "g3.css", "v.css"]);
    }
    Ok(())
}

/// Global CSS files that are used by exactly the same pages must not share a chunk when every page
/// loads other global CSS between them. That would move one of them across it and change the
/// cascade.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn global_css_is_not_merged_across_css_every_page_loads_in_between() -> Result<()> {
    for (graph_algorithm, nested) in VARIANTS {
        let what = describe(graph_algorithm, nested);
        let observed = observe("global-separated", graph_algorithm, nested).await?;
        observed.check_invariants(&what);
        observed
            .find("page1.js")
            .assert_order(&what, &["g1.css", "x.css", "g2.css"]);
        observed
            .find("page2.js")
            .assert_order(&what, &["g1.css", "y.css", "g2.css"]);
    }
    Ok(())
}

/// Like above, but only one of the pages loads other global CSS between them.
///
/// Only for the graph algorithm. The default algorithm guesses dependencies from the import order
/// of all pages: `x.css` isn't on every page that uses `g2.css`, so it assumes that their order
/// doesn't matter, merges `g1.css` and `g2.css`, and `page1.js` loads `x.css` last.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn graph_algorithm_keeps_global_css_order_of_a_single_page() -> Result<()> {
    for nested in [true, false] {
        let what = describe(true, nested);
        let observed = observe("global-sandwich", true, nested).await?;
        observed.check_invariants(&what);
        observed
            .find("page1.js")
            .assert_order(&what, &["g1.css", "x.css", "g2.css"]);
        observed
            .find("page2.js")
            .assert_order(&what, &["g1.css", "g2.css"]);
    }
    Ok(())
}
