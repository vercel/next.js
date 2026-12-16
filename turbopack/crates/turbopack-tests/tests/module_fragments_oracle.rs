#![cfg(test)]
#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

use std::{env, fmt::Write as _, fs, path::Path, process::Command};

use anyhow::{Context, Result};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    Effects, ResolvedVc, TurboTasks, Vc, read_strongly_consistent_and_apply_effects, take_effects,
};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{DiskFileSystem, FileSystem, FileSystemPath};
use turbopack::{
    ModuleAssetContext,
    global_module_ids::get_global_module_id_strategy,
    module_options::{EcmascriptOptionsContext, ModuleOptionsContext},
};
use turbopack_browser::BrowserChunkingContext;
use turbopack_core::{
    asset::Asset,
    chunk::{
        ChunkingConfig, ChunkingContext, ChunkingContextExt, availability_info::AvailabilityInfo,
    },
    compile_time_info::CompileTimeInfo,
    context::AssetContext,
    environment::{BrowserEnvironment, Environment, ExecutionEnvironment, NodeJsEnvironment},
    file_source::FileSource,
    ident::Layer,
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        binding_usage_info::compute_binding_usage_info,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey},
        split_modules::split_module_graph,
    },
    output::{OutputAsset, OutputAssets, OutputAssetsWithReferenced},
    reference_type::ReferenceType,
    resolve::options::{ImportMap, ImportMapping},
};
use turbopack_ecmascript::{chunk::EcmascriptChunkType, emit_options::EcmascriptEmitOptions};
use turbopack_ecmascript_runtime::RuntimeType;
use turbopack_nodejs::NodeJsChunkingContext;
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;

// Deterministic xorshift64* PRNG for reproducible fuzz seeds.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1)
    }
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545F4914F6CDD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
}

/// Generate a random multi-chunk ESM module graph exercising:
/// - Independent functions, arrow functions, literals, pure classes, impure classes
/// - `/*#__PURE__*/` calls (imported factory + local callee with/without mutable closure)
/// - Attached property assignments (`Comp.displayName = "..."`)
/// - Shared private helpers, mutual recursion, shared object identity (`===`)
/// - Mutable `let` state with writers and live readers
/// - Top-level side effects & bare side-effectful imports
/// - Multi-declarator `const a = ..., b = ...`
/// - Re-exports alongside locals (`EcmascriptModuleLocalsModule`)
/// - Cascading multi-hop DAG splits across async route chunks
fn generate_graph(seed: u64, dir: &Path) -> Result<()> {
    let mut rng = Rng::new(seed);
    let lib_count = 3 + rng.below(4); // 3..=6 shared library modules
    let route_count = 3 + rng.below(2); // 3..=4 dynamically imported routes

    // Side-effect helper factory
    fs::write(
        dir.join("factory.js"),
        r#"
export function makeTagged(tag, payload) {
  return { tag, payload };
}
export function logInit(name) {
  globalThis.__log.push(name);
  return { init: name };
}
"#,
    )?;

    // Track exported symbol names per lib so downstream libs and routes can import them.
    let mut lib_exports: Vec<Vec<String>> = Vec::with_capacity(lib_count);

    for i in 0..lib_count {
        let mut src = String::new();
        let mut exports = Vec::new();

        // Optional bare side-effect module for this lib
        if rng.chance(40) {
            let se_name = format!("se_{i}.js");
            fs::write(
                dir.join(&se_name),
                format!("globalThis.__log.push('se:{i}');\n"),
            )?;
            writeln!(src, "import './{se_name}';")?;
        }

        writeln!(src, "import {{ makeTagged, logInit }} from './factory.js';")?;

        // Import some exports from earlier libs (forming a multi-hop DAG -> cascading splits!)
        let mut upstream_refs: Vec<String> = Vec::new();
        for prev in 0..i {
            if !lib_exports[prev].is_empty() && rng.chance(60) {
                let count = 1 + rng.below(lib_exports[prev].len().min(3));
                let mut picked = Vec::new();
                for _ in 0..count {
                    let sym = &lib_exports[prev][rng.below(lib_exports[prev].len())];
                    if !picked.contains(sym) {
                        picked.push(sym.clone());
                    }
                }
                let aliases: Vec<String> = picked
                    .iter()
                    .map(|s| format!("{s} as u{prev}_{s}"))
                    .collect();
                writeln!(
                    src,
                    "import {{ {} }} from './lib_{prev}.js';",
                    aliases.join(", ")
                )?;
                for s in picked {
                    upstream_refs.push(format!("u{prev}_{s}"));
                }
            }
        }

        // Optional top-level init side effect
        let has_init = rng.chance(55);
        if has_init {
            writeln!(src, "const init_{i} = logInit('lib_{i}');")?;
        }

        // Shared private helper + mutual recursion + shared identity object
        writeln!(src, "const sharedObj_{i} = {{ lib: {i} }};")?;
        writeln!(
            src,
            "function recA_{i}(n) {{ return n <= 0 ? 1 : recB_{i}(n - 1) + 1; }}"
        )?;
        writeln!(
            src,
            "function recB_{i}(n) {{ return n <= 0 ? 0 : recA_{i}(n - 1) + 2; }}"
        )?;

        // Mutable let state + local PURE closure soundness test
        let has_mutable = rng.chance(70);
        if has_mutable {
            writeln!(src, "let mut_{i} = {i};")?;
            if rng.chance(50) {
                // Local PURE callee reading mutable state before mutation -> must stay in init!
                writeln!(src, "function snap_{i}() {{ return mut_{i}; }}")?;
                writeln!(src, "const snapVal_{i} = /*#__PURE__*/ snap_{i}();")?;
                writeln!(src, "mut_{i} += 10;")?;
                writeln!(
                    src,
                    "export function getSnap_{i}() {{ return snapVal_{i}; }}"
                )?;
                exports.push(format!("getSnap_{i}"));
            }
            writeln!(
                src,
                "export function incMut_{i}(d) {{ mut_{i} += d; return mut_{i}; }}"
            )?;
            writeln!(src, "export function readMut_{i}() {{ return mut_{i}; }}")?;
            exports.push(format!("incMut_{i}"));
            exports.push(format!("readMut_{i}"));
        }

        // Multi-declarator const
        writeln!(
            src,
            "const mA_{i} = 'mA:{i}', mB_{i} = 'mB:{i}', mC_{i} = 'mC:{i}';"
        )?;

        // Pure class vs impure class
        writeln!(
            src,
            "export class PureCls_{i} {{ val() {{ return mA_{i}; }} }}"
        )?;
        exports.push(format!("PureCls_{i}"));
        if rng.chance(40) {
            writeln!(
                src,
                "export class ImpureCls_{i} {{ static s = logInit('cls_{i}'); val() {{ return \
                 mB_{i}; }} }}"
            )?;
            exports.push(format!("ImpureCls_{i}"));
        }

        // 4..=6 independent exports with various mixes of upstream calls, PURE calls, displayName,
        // shared helpers
        let export_count = 4 + rng.below(3);
        for e in 0..export_count {
            let name = format!("exp_{i}_{e}");
            let mut body_parts = vec![format!("'v:{i}:{e}'")];
            if !upstream_refs.is_empty() && rng.chance(60) {
                let uref = &upstream_refs[rng.below(upstream_refs.len())];
                if uref.contains("Cls_") {
                    body_parts.push(format!("new {uref}().val()"));
                } else {
                    body_parts.push(format!(
                        "(typeof {uref} === 'function' ? String({uref}(1)) : String({uref}.tag ?? \
                         {uref}))"
                    ));
                }
            }
            if rng.chance(45) {
                body_parts.push(format!("String(recA_{i}(3))"));
            }
            if has_init && rng.chance(40) {
                body_parts.push(format!("init_{i}.init"));
            }
            match e % 4 {
                0 => {
                    // PURE call + attached displayName
                    writeln!(
                        src,
                        "export const {name} = /*#__PURE__*/ makeTagged('{name}', () => \
                         [{parts}].join('|'));",
                        parts = body_parts.join(", ")
                    )?;
                    writeln!(src, "{name}.displayName = 'DN_{name}';")?;
                }
                1 => {
                    // Arrow function reading multi-declarator + shared object
                    writeln!(
                        src,
                        "export const {name} = () => ({{ v: [{parts}, mC_{i}].join('|'), id: \
                         sharedObj_{i} }});",
                        parts = body_parts.join(", ")
                    )?;
                }
                2 => {
                    // Function declaration
                    writeln!(
                        src,
                        "export function {name}() {{ return [{parts}, mA_{i}].join('|'); }}",
                        parts = body_parts.join(", ")
                    )?;
                }
                _ => {
                    // Function declaration using sharedObj
                    writeln!(
                        src,
                        "export function {name}() {{ return {{ v: [{parts}].join('|'), id: \
                         sharedObj_{i} }}; }}",
                        parts = body_parts.join(", ")
                    )?;
                }
            }
            exports.push(name);
        }

        // Occasionally add a re-export alongside locals (exercises EcmascriptModuleLocalsModule
        // splitting!)
        if i > 0 && !lib_exports[i - 1].is_empty() && rng.chance(50) {
            let reexp = &lib_exports[i - 1][0];
            writeln!(
                src,
                "export {{ {reexp} as reexp_{i} }} from './lib_{}.js';",
                i - 1
            )?;
        }

        fs::write(dir.join(format!("lib_{i}.js")), src)?;
        lib_exports.push(exports);
    }

    // Generate routes that dynamically load different subsets of exports from each lib
    for r in 0..route_count {
        let mut src = String::new();
        let mut calls = Vec::new();
        let mut shared_ids = Vec::new();

        for i in 0..lib_count {
            if lib_exports[i].is_empty() || !rng.chance(75) {
                continue;
            }
            let pick_count = 1 + rng.below(3.min(lib_exports[i].len()));
            let mut picked = Vec::new();
            for _ in 0..pick_count {
                let sym = &lib_exports[i][rng.below(lib_exports[i].len())];
                if !picked.contains(sym) {
                    picked.push(sym.clone());
                }
            }
            writeln!(
                src,
                "import {{ {} }} from './lib_{i}.js';",
                picked.join(", ")
            )?;
            for sym in picked {
                if sym.starts_with("PureCls_") || sym.starts_with("ImpureCls_") {
                    calls.push(format!("['{sym}', new {sym}().val()]"));
                } else if sym.starts_with("incMut_") {
                    calls.push(format!("['{sym}', {sym}({r} + 1)]"));
                } else if sym.starts_with("readMut_") || sym.starts_with("getSnap_") {
                    calls.push(format!("['{sym}', {sym}()]"));
                } else {
                    calls.push(format!(
                        "['{sym}', typeof {sym} === 'function' ? (() => {{ const res = {sym}(); \
                         return res && typeof res === 'object' ? res.v : res; }})() : \
                         ({sym}.displayName + ':' + {sym}.payload())]"
                    ));
                    shared_ids.push(format!(
                        "(typeof {sym} === 'function' ? (() => {{ const res = {sym}(); return res \
                         && res.id ? res.id : null; }})() : null)"
                    ));
                }
            }
        }

        writeln!(
            src,
            "export function runRoute() {{ return {{ vals: [{}], ids: [{}].filter(Boolean) }}; }}",
            calls.join(", "),
            shared_ids.join(", ")
        )?;
        fs::write(dir.join(format!("route_{r}.js")), src)?;
    }

    // Entry point: dynamically imports all routes in deterministic order and prints observable
    // result + identity matrix + side-effect log.
    let mut entry = String::from(
        "globalThis.__log = [];\nasync function main() {\n  const out = [];\n  const allIds = \
         [];\n",
    );
    for r in 0..route_count {
        writeln!(
            entry,
            "  const r{r} = (await import('./route_{r}.js')).runRoute();"
        )?;
        writeln!(entry, "  out.push(r{r}.vals);")?;
        writeln!(entry, "  allIds.push(...r{r}.ids);")?;
    }
    // Check pairwise object identity `===` across all returned shared objects!
    entry.push_str(
        r#"  const idMatrix = allIds.map((a) => allIds.map((b) => a === b));
  console.log(JSON.stringify({ out, idMatrix, log: globalThis.__log }));
}
main().catch((e) => { console.error(e); process.exit(1); });
"#,
    );
    fs::write(dir.join("index.js"), entry)?;
    Ok(())
}

#[turbo_tasks::value(serialization = "skip")]
struct OracleAppResult {
    entry: FileSystemPath,
    split_count: usize,
}

#[turbo_tasks::function(operation, root)]
async fn build_oracle_app(
    root_dir: RcStr,
    out_subdir: RcStr,
    module_fragments_enabled: bool,
    scope_hoisting: bool,
) -> Result<Vc<OracleAppResult>> {
    let project_fs = DiskFileSystem::new(rcstr!("oracle"), Vc::cell(root_dir));
    let project_root = project_fs.root().owned().await?;
    let entry_path = project_root.join("index.js")?;
    let out_root = project_root.join(&out_subdir)?;

    let env = Environment::new(ExecutionEnvironment::NodeJsLambda(
        NodeJsEnvironment::default().resolved_cell(),
    ))
    .to_resolved()
    .await?;
    let compile_time_info = CompileTimeInfo::builder(env).cell().await?;

    let asset_context: Vc<Box<dyn AssetContext>> = Vc::upcast(ModuleAssetContext::new(
        Default::default(),
        compile_time_info,
        ModuleOptionsContext {
            ecmascript: EcmascriptOptionsContext {
                import_externals: true,
                mangle_export_names: true,
                ..Default::default()
            },
            environment: Some(env),
            follow_reexports: true,
            module_fragments_enabled,
            ..Default::default()
        }
        .cell(),
        ResolveOptionsContext {
            enable_node_native_modules: true,
            enable_node_externals: true,
            module: true,
            ..Default::default()
        }
        .cell(),
        Layer::new(rcstr!("oracle")),
    ));

    let entry_module = asset_context
        .process(
            Vc::upcast(FileSource::new(entry_path)),
            ReferenceType::Undefined,
        )
        .module()
        .to_resolved()
        .await?;

    let entry_modules = vec![entry_module];
    let single_graph = SingleModuleGraph::new_with_entries(
        GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
            modules: entry_modules.clone(),
            heuristics: Default::default(),
        }])
        .resolved_cell(),
        ModuleGraphOptions {
            include_binding_usage: true,
            include_side_effects: true,
            include_mergeable: scope_hoisting,
            include_ident_strings: true,
            ..Default::default()
        },
    );

    let base_graph = ModuleGraph::from_graphs(vec![single_graph], None);
    let mut binding_usage = compute_binding_usage_info(base_graph, true, false);
    let mut module_graph = ModuleGraph::from_graphs(vec![single_graph], Some(binding_usage));
    if module_fragments_enabled {
        let (split_graph, split_bu) =
            split_module_graph(vec![single_graph], module_graph, binding_usage);
        module_graph = split_graph;
        binding_usage = split_bu;
    }
    let module_graph = module_graph.connect();

    let ecma_opts = EcmascriptEmitOptions::builder()
        .preset_minify_optimal_size()
        .build();

    let chunking_context: Vc<Box<dyn ChunkingContext>> = Vc::upcast(
        NodeJsChunkingContext::builder(
            project_root.clone(),
            out_root.clone(),
            rcstr!("."),
            out_root.clone(),
            out_root.clone(),
            out_root.clone(),
            env,
            RuntimeType::Production,
        )
        .module_merging(scope_hoisting)
        .export_usage(Some(binding_usage.connect().to_resolved().await?))
        .unused_references(
            binding_usage
                .connect()
                .unused_references()
                .to_resolved()
                .await?,
        )
        .module_id_strategy(
            get_global_module_id_strategy(module_graph)
                .to_resolved()
                .await?,
        )
        .emit_option(ResolvedVc::upcast(ecma_opts.resolved_cell()))
        .chunking_config(
            Vc::<EcmascriptChunkType>::default().to_resolved().await?,
            ChunkingConfig {
                min_chunk_size: 0,
                max_chunk_count_per_group: 40,
                max_merge_chunk_size: 200_000,
                ..Default::default()
            },
        )
        .build(),
    );

    let entry_chunk = chunking_context
        .entry_chunk_group(
            out_root.join("entry.js")?,
            ChunkGroupKey::Entry(entry_modules),
            module_graph,
            OutputAssets::empty(),
            OutputAssets::empty(),
            AvailabilityInfo::root(),
        )
        .await?
        .asset;

    let all_assets = OutputAssetsWithReferenced {
        assets: ResolvedVc::cell(vec![entry_chunk]),
        referenced_assets: ResolvedVc::cell(vec![]),
        references: ResolvedVc::cell(vec![]),
    }
    .cell()
    .expand_all_assets()
    .await?;

    for asset in all_assets.iter() {
        let path = asset.path().owned().await?;
        let content = asset.content().file_content();
        path.write(content).as_side_effect().await?;
    }

    let split_count = match binding_usage.connect().await?.split_redirects() {
        Some(redirects) => redirects.await?.len(),
        None => 0,
    };

    Ok(OracleAppResult {
        entry: entry_chunk.path().owned().await?,
        split_count,
    }
    .cell())
}

#[turbo_tasks::value(serialization = "skip")]
struct OracleBuildOutput {
    entry: FileSystemPath,
    split_count: usize,
    effects: Effects,
}

#[turbo_tasks::function(operation, root)]
async fn build_oracle_app_with_effects(
    root_dir: RcStr,
    out_subdir: RcStr,
    module_fragments_enabled: bool,
    scope_hoisting: bool,
) -> Result<Vc<OracleBuildOutput>> {
    let op = build_oracle_app(
        root_dir,
        out_subdir,
        module_fragments_enabled,
        scope_hoisting,
    );
    let result = op.read_strongly_consistent().await?;
    let effects = take_effects(op).await?;
    Ok(OracleBuildOutput {
        entry: result.entry.clone(),
        split_count: result.split_count,
        effects,
    }
    .cell())
}

async fn build_and_exec(
    dir: &Path,
    out_subdir: &str,
    module_fragments_enabled: bool,
    scope_hoisting: bool,
) -> Result<(String, usize)> {
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions::default(),
        noop_backing_storage(),
    ));
    let root_str: RcStr = dir.to_string_lossy().into_owned().into();
    let out_sub: RcStr = out_subdir.into();
    let (entry_rel, split_count): (FileSystemPath, usize) = tt
        .run_once(async move {
            let op = build_oracle_app_with_effects(
                root_str,
                out_sub,
                module_fragments_enabled,
                scope_hoisting,
            );
            let out = read_strongly_consistent_and_apply_effects(op, |o| &o.effects).await?;
            Ok((out.entry.clone(), out.split_count))
        })
        .await?;

    let entry_disk = dir.join(entry_rel.path.as_str());
    let out = Command::new("node")
        .arg(&entry_disk)
        .output()
        .with_context(|| format!("failed to execute node on {}", entry_disk.display()))?;
    if !out.status.success() {
        anyhow::bail!(
            "node execution failed (fragments={module_fragments_enabled}, \
             scope_hoisting={scope_hoisting}):\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
    Ok((
        String::from_utf8(out.stdout)?.trim().to_string(),
        split_count,
    ))
}

#[tokio::test]
async fn module_fragments_differential_oracle() -> Result<()> {
    let seeds: usize = env::var("TURBOPACK_ORACLE_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(25);
    let start_seed: u64 = env::var("TURBOPACK_ORACLE_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1);

    let tmp_root = env::temp_dir().join(format!("turbopack-mf-oracle-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp_root);
    fs::create_dir_all(&tmp_root)?;
    let tmp_root = fs::canonicalize(&tmp_root)?;

    let mut total_splits = 0usize;
    for offset in 0..seeds {
        let seed = start_seed + offset as u64;
        let scope_hoisting = seed % 2 == 1;
        let seed_dir = tmp_root.join(format!("seed_{seed}"));
        fs::create_dir_all(&seed_dir)?;
        generate_graph(seed, &seed_dir)?;

        let (baseline, baseline_splits) =
            build_and_exec(&seed_dir, "out_base", false, scope_hoisting)
                .await
                .with_context(|| format!("baseline failed on seed {seed}"))?;
        assert_eq!(baseline_splits, 0);
        let (fragments, frag_splits) = build_and_exec(&seed_dir, "out_frag", true, scope_hoisting)
            .await
            .with_context(|| format!("fragments failed on seed {seed}"))?;
        total_splits += frag_splits;

        assert_eq!(
            fragments,
            baseline,
            "Observable mismatch on seed {seed} (scope_hoisting={scope_hoisting})! Inputs kept at \
             {}",
            seed_dir.display()
        );
        let _ = fs::remove_dir_all(&seed_dir);
    }

    assert!(
        total_splits > 0,
        "expected module_fragments_differential_oracle to actually split at least one module"
    );

    let _ = fs::remove_dir_all(&tmp_root);
    Ok(())
}

#[turbo_tasks::value(serialization = "skip")]
struct BrowserSplitResult {
    split_count: usize,
    chunks: Vec<(RcStr, RcStr)>,
}

#[turbo_tasks::function(operation, root)]
async fn build_browser_split_app(root_dir: RcStr) -> Result<Vc<BrowserSplitResult>> {
    let project_fs = DiskFileSystem::new(rcstr!("browser-split"), Vc::cell(root_dir));
    let project_root = project_fs.root().owned().await?;
    let entry_path = project_root.join("index.js")?;
    let out_root = project_root.join("out")?;

    let env = Environment::new(ExecutionEnvironment::Browser(
        BrowserEnvironment {
            dom: true,
            web_worker: false,
            service_worker: false,
            browserslist_query: rcstr!("last 1 Chrome versions"),
        }
        .resolved_cell(),
    ))
    .to_resolved()
    .await?;
    let compile_time_info = CompileTimeInfo::builder(env).cell().await?;

    let mut import_map = ImportMap::empty();
    import_map.insert_exact_alias(rcstr!("empty-alias"), ImportMapping::Empty.resolved_cell());
    import_map.insert_exact_alias(
        rcstr!("ignore-alias"),
        ImportMapping::Ignore.resolved_cell(),
    );

    let asset_context: Vc<Box<dyn AssetContext>> = Vc::upcast(ModuleAssetContext::new(
        Default::default(),
        compile_time_info,
        ModuleOptionsContext {
            ecmascript: EcmascriptOptionsContext {
                enable_types: false,
                ..Default::default()
            },
            follow_reexports: true,
            module_fragments_enabled: true,
            ..Default::default()
        }
        .cell(),
        ResolveOptionsContext {
            enable_node_modules: Some(project_root.clone()),
            browser: true,
            import_map: Some(import_map.resolved_cell()),
            ..Default::default()
        }
        .cell(),
        Layer::new(rcstr!("browser")),
    ));

    let entry_module = asset_context
        .process(
            Vc::upcast(FileSource::new(entry_path)),
            ReferenceType::Entry(Default::default()),
        )
        .module()
        .to_resolved()
        .await?;

    let entry_modules = vec![entry_module];
    let single_graph = SingleModuleGraph::new_with_entries(
        GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
            modules: entry_modules.clone(),
            heuristics: Default::default(),
        }])
        .resolved_cell(),
        ModuleGraphOptions {
            include_binding_usage: true,
            include_side_effects: true,
            include_mergeable: true,
            include_ident_strings: true,
            ..Default::default()
        },
    );

    let base_graph = ModuleGraph::from_graphs(vec![single_graph], None);
    let binding_usage = compute_binding_usage_info(base_graph, true, false);
    let module_graph = ModuleGraph::from_graphs(vec![single_graph], Some(binding_usage));
    let (split_graph, split_bu) =
        split_module_graph(vec![single_graph], module_graph, binding_usage);
    let module_graph = split_graph.connect();

    let chunking_context: Vc<Box<dyn ChunkingContext>> = Vc::upcast(
        BrowserChunkingContext::builder(
            project_root.clone(),
            out_root.clone(),
            rcstr!("."),
            out_root.clone(),
            out_root.clone(),
            out_root.clone(),
            env,
            RuntimeType::Production,
        )
        .module_merging(true)
        .export_usage(Some(split_bu.connect().to_resolved().await?))
        .unused_references(split_bu.connect().unused_references().to_resolved().await?)
        .chunking_config(
            Vc::<EcmascriptChunkType>::default().to_resolved().await?,
            ChunkingConfig {
                min_chunk_size: 0,
                max_chunk_count_per_group: 40,
                max_merge_chunk_size: 200_000,
                ..Default::default()
            },
        )
        .build(),
    );

    let all_assets = chunking_context
        .evaluated_chunk_group_assets(
            entry_module.ident(),
            ChunkGroupKey::Entry(entry_modules),
            module_graph,
            OutputAssets::empty(),
            AvailabilityInfo::root(),
        )
        .expand_all_assets()
        .await?;

    let mut chunks = Vec::new();
    for asset in all_assets.iter() {
        let path = asset.path().await?.path.clone();
        if path.ends_with(".js")
            && let Some(content) = asset.content().file_content().await?.as_content()
        {
            chunks.push((path, RcStr::from(content.content().to_str()?)));
        }
    }

    let split_count = match split_bu.connect().await?.split_redirects() {
        Some(redirects) => redirects.await?.len(),
        None => 0,
    };

    Ok(BrowserSplitResult {
        split_count,
        chunks,
    }
    .cell())
}

#[tokio::test]
async fn browser_module_fragments_empty_and_splitting() -> Result<()> {
    let dir = env::temp_dir().join(format!("turbopack-mf-browser-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir)?;
    let dir = fs::canonicalize(&dir)?;

    fs::write(
        dir.join("lib.js"),
        r#"
import emptyDefault from 'empty-alias'
import * as emptyNs from 'empty-alias'
import ignoredVal from 'ignore-alias'

export function useEmptyA() {
  return ['BROWSER_A_MARKER', emptyDefault, emptyNs, ignoredVal]
}
export function useOnlyB() {
  return 'BROWSER_B_MARKER'
}
"#,
    )?;
    fs::write(
        dir.join("route-a.js"),
        "import { useEmptyA } from './lib'\nexport const runA = () => useEmptyA()\n",
    )?;
    fs::write(
        dir.join("route-b.js"),
        "import { useOnlyB } from './lib'\nexport const runB = () => useOnlyB()\n",
    )?;
    fs::write(
        dir.join("index.js"),
        "export const load = () => Promise.all([import('./route-a'), import('./route-b')])\n",
    )?;

    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions::default(),
        noop_backing_storage(),
    ));
    let root_str: RcStr = dir.to_string_lossy().into_owned().into();
    let result = tt
        .run_once(async move {
            let op = build_browser_split_app(root_str);
            let out = op.read_strongly_consistent().await?;
            Ok((out.split_count, out.chunks.clone()))
        })
        .await?;

    let (split_count, chunks) = result;
    assert!(
        split_count >= 1,
        "expected lib.js to split under BrowserChunkingContext"
    );

    let chunk_a = chunks
        .iter()
        .find(|(_, code)| code.contains("BROWSER_A_MARKER"))
        .context("expected chunk containing BROWSER_A_MARKER")?;
    assert!(
        !chunk_a.1.contains("BROWSER_B_MARKER"),
        "route-a chunk must not contain BROWSER_B_MARKER"
    );
    // `emptyDefault`, `emptyNs`, and `ignoredVal` must have been rewritten by EsmBindings
    // (to `void 0` / `{}`), not left behind as unbound identifiers causing ReferenceErrors.
    assert!(
        !chunk_a.1.contains("emptyDefault"),
        "emptyDefault binding was dropped instead of rewritten:\n{}",
        chunk_a.1
    );
    assert!(
        !chunk_a.1.contains("emptyNs"),
        "emptyNs binding was dropped instead of rewritten:\n{}",
        chunk_a.1
    );
    assert!(
        !chunk_a.1.contains("ignoredVal"),
        "ignoredVal binding was dropped instead of rewritten:\n{}",
        chunk_a.1
    );

    let _ = fs::remove_dir_all(&dir);
    Ok(())
}
