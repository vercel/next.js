use std::io::Write;

use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use bincode::{Decode, Encode};
use next_core::{
    next_app::{AppPage, PageSegment, PageType},
    next_workflows::{
        NodeJsModuleInWorkflowIssue, WORKFLOW_USER_BUILTIN_PREFIX, WorkflowModuleManifest,
        parse_workflow_manifest,
    },
};
use rustc_hash::FxHashSet;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{FxIndexMap, NonLocalValue, ResolvedVc, TryJoinIterExt, Vc};
use turbo_tasks_env::ProcessEnv;
use turbo_tasks_fs::{File, FileContent, FileSystemPath, rope::RopeBuilder};
use turbopack::ModuleAssetContext;
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::{ChunkingContext, EntryChunkGroupResult, availability_info::AvailabilityInfo},
    context::AssetContext,
    file_source::FileSource,
    ident::AssetIdent,
    issue::IssueExt,
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        binding_usage_info::compute_binding_usage_info,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::OutputAssets,
    reference_type::{CommonJsReferenceSubType, EntryReferenceSubType, ReferenceType},
    resolve::{
        ModulePart, ResolveErrorMode, origin::PlainResolveOrigin, parse::Request, pattern::Pattern,
    },
    source::Source,
    source_map::{GenerateSourceMap, SourceMapType},
    virtual_output::VirtualOutputAsset,
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::{
    EcmascriptParsable, module_fragments::part::module::EcmascriptModulePartAsset,
    parse::ParseResult,
};
use turbopack_resolve::ecmascript::cjs_resolve;

use crate::project::Project;

pub fn workflow_flow_app_page(route_prefix: &str) -> Result<AppPage> {
    let mut segments = Vec::new();
    for part in route_prefix.split('/').filter(|s| !s.is_empty()) {
        segments.push(PageSegment::parse(part)?);
    }
    segments.push(PageSegment::Static(rcstr!(".well-known")));
    segments.push(PageSegment::Static(rcstr!("workflow")));
    segments.push(PageSegment::Static(rcstr!("v1")));
    segments.push(PageSegment::Static(rcstr!("flow")));
    segments.push(PageSegment::PageType(PageType::Route));
    Ok(AppPage(segments))
}

pub fn workflow_webhook_app_page(route_prefix: &str) -> Result<AppPage> {
    let mut segments = Vec::new();
    for part in route_prefix.split('/').filter(|s| !s.is_empty()) {
        segments.push(PageSegment::parse(part)?);
    }
    segments.push(PageSegment::Static(rcstr!(".well-known")));
    segments.push(PageSegment::Static(rcstr!("workflow")));
    segments.push(PageSegment::Static(rcstr!("v1")));
    segments.push(PageSegment::Static(rcstr!("webhook")));
    segments.push(PageSegment::Dynamic(rcstr!("token")));
    segments.push(PageSegment::PageType(PageType::Route));
    Ok(AppPage(segments))
}

pub fn workflow_flow_pathname(route_prefix: &str) -> RcStr {
    if route_prefix.is_empty() {
        rcstr!("/.well-known/workflow/v1/flow")
    } else {
        format!("{route_prefix}/.well-known/workflow/v1/flow").into()
    }
}

pub fn workflow_webhook_pathname(route_prefix: &str) -> RcStr {
    if route_prefix.is_empty() {
        rcstr!("/.well-known/workflow/v1/webhook/[token]")
    } else {
        format!("{route_prefix}/.well-known/workflow/v1/webhook/[token]").into()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
struct ParsedWorkflowModule {
    path: FileSystemPath,
    has_workflows: bool,
    has_steps: bool,
    has_classes: bool,
    manifest_json: RcStr,
}

#[turbo_tasks::value(transparent)]
struct OptionParsedWorkflowModule(Option<ParsedWorkflowModule>);

/// Inspects a single transformed module's cached AST for the `/**__internal_workflows{...}*/`
/// metadata emitted by the native Rust workflow transform.
#[turbo_tasks::function]
async fn parse_module_workflow_manifest(
    module: ResolvedVc<Box<dyn Module>>,
) -> Result<Vc<OptionParsedWorkflowModule>> {
    let Some(ecmascript_asset) = ResolvedVc::try_sidecast::<Box<dyn EcmascriptParsable>>(module)
    else {
        return Ok(Vc::cell(None));
    };

    // Fast path: skip Next.js framework internals and React core packages inside `node_modules/`,
    // which never contain `"use workflow"` / `"use step"` directives or `@workflow/serde` classes.
    let path = module.ident().await?.path.clone();
    let path_str = path.path.as_str();
    if path_str.contains(".next-internal/") {
        return Ok(Vc::cell(None));
    }
    if let Some((_, after_nm)) = path_str.rsplit_once("node_modules/")
        && (after_nm.starts_with("next/dist/")
            || after_nm.starts_with("react-dom/")
            || after_nm.starts_with("react/cjs/")
            || after_nm.starts_with("scheduler/"))
    {
        return Ok(Vc::cell(None));
    }

    let original_asset =
        if let Some(part_module) = ResolvedVc::try_downcast_type::<EcmascriptModulePartAsset>(module)
        {
            let part_module = part_module.await?;
            if matches!(part_module.part, ModulePart::Evaluation | ModulePart::Facade) {
                return Ok(Vc::cell(None));
            }
            ResolvedVc::upcast(part_module.full_module)
        } else {
            ecmascript_asset
        };

    let parsed = original_asset.failsafe_parse().await?;
    let ParseResult::Ok { program, .. } = &*parsed else {
        return Ok(Vc::cell(None));
    };

    let Some(manifest) = parse_workflow_manifest(program) else {
        return Ok(Vc::cell(None));
    };

    let manifest_json: RcStr = serde_json::to_string(&manifest)?.into();
    Ok(Vc::cell(Some(ParsedWorkflowModule {
        path,
        has_workflows: manifest.has_workflows(),
        has_steps: manifest.has_steps(),
        has_classes: manifest.has_classes(),
        manifest_json,
    })))
}

async fn collect_manifests_from_graph(
    graph: Vc<ModuleGraph>,
) -> Result<Vec<ParsedWorkflowModule>> {
    let mut modules = Vec::new();
    for layer in graph.iter_graphs().await?.iter() {
        let layer = layer.connect();
        for module in layer.await?.iter_reachable_modules()? {
            modules.push(module);
        }
    }

    let parsed = modules
        .into_iter()
        .map(|module| parse_module_workflow_manifest(*module))
        .try_join()
        .await?;

    Ok(parsed
        .into_iter()
        .filter_map(|opt| opt.as_ref().cloned())
        .collect())
}

#[turbo_tasks::value]
#[derive(Debug, Clone)]
pub struct WorkflowBundleResult {
    pub step_files: Vec<FileSystemPath>,
    pub serde_files: Vec<FileSystemPath>,
    pub manifest_json: RcStr,
    pub vm_code: RcStr,
    pub vm_bundle_rel_path: RcStr,
}

async fn resolve_optional_module(
    asset_context: Vc<Box<dyn AssetContext>>,
    project_path: &FileSystemPath,
    specifier: RcStr,
) -> Result<Option<ResolvedVc<Box<dyn Module>>>> {
    let origin = PlainResolveOrigin::new(asset_context, project_path.join("_")?);
    let result = cjs_resolve(
        Vc::upcast(origin),
        Request::parse(Pattern::Constant(specifier)),
        CommonJsReferenceSubType::Undefined,
        None,
        ResolveErrorMode::Ignore,
    )
    .await?;
    result.first_module().await
}

async fn build_vm_entry_and_graph(
    project_path: &FileSystemPath,
    vm_asset_context: Vc<Box<dyn AssetContext>>,
    init_module: ResolvedVc<Box<dyn Module>>,
    vm_paths: &[FileSystemPath],
    is_production: bool,
) -> Result<(ResolvedVc<Box<dyn Module>>, Vc<ModuleGraph>)> {
    let mut import_map: FxIndexMap<RcStr, ResolvedVc<Box<dyn Module>>> = FxIndexMap::default();
    import_map.insert(rcstr!("WF_INIT"), init_module);

    let vm_modules: Vec<ResolvedVc<Box<dyn Module>>> = vm_paths
        .iter()
        .map(|path| {
            let path = path.clone();
            async move {
                vm_asset_context
                    .process(Vc::upcast(FileSource::new(path)), ReferenceType::Undefined)
                    .module()
                    .to_resolved()
                    .await
            }
        })
        .try_join()
        .await?;

    let mut entry_code = RopeBuilder::from("import \"WF_INIT\";\n");
    let mut namespaces: Vec<String> = Vec::with_capacity(vm_modules.len());

    for (idx, module) in vm_modules.into_iter().enumerate() {
        let key: RcStr = format!("WF_MOD_{idx}").into();
        let ns = format!("__wf_{idx}");
        import_map.insert(key.clone(), module);
        writeln!(entry_code, "import * as {ns} from \"{key}\";")?;
        namespaces.push(ns);
    }

    if !namespaces.is_empty() {
        writeln!(entry_code, "void [{}];", namespaces.join(", "))?;
    }

    let entry_path = project_path.join(".next-internal/workflow/vm-entry.mjs")?;
    let entry_source = VirtualSource::new_with_ident(
        AssetIdent::from_path(entry_path)
            .with_modifier(rcstr!("workflow vm entry"))
            .into_vc(),
        AssetContent::file(FileContent::Content(File::from(entry_code.build())).cell()),
    );
    let entry_module = vm_asset_context
        .process(
            Vc::upcast(entry_source),
            ReferenceType::Internal(ResolvedVc::cell(import_map.into())),
        )
        .module()
        .to_resolved()
        .await?;

    let single_graph = SingleModuleGraph::new_with_entry(
        ChunkGroupEntry::Entry {
            modules: vec![entry_module],
            heuristics: EntryHeuristics::default(),
        },
        ModuleGraphOptions {
            include_ident_strings: false,
            include_side_effects: is_production,
            include_mergeable: false,
            include_traced: false,
            include_binding_usage: false,
            force_activated: false,
        },
    );
    let vm_graph = ModuleGraph::from_graphs(vec![single_graph], None).connect();
    Ok((entry_module, vm_graph))
}

async fn emit_surviving_user_builtin_issues(
    entry_module: ResolvedVc<Box<dyn Module>>,
    vm_graph: Vc<ModuleGraph>,
    project_path: &FileSystemPath,
) -> Result<()> {
    // Fast path: check whether ANY user-builtin stub exists in `vm_graph` before paying
    // for binding-usage tree-shaking analysis.
    let mut has_user_builtins = false;
    for layer in vm_graph.iter_graphs().await?.iter() {
        let layer = layer.connect();
        for module in layer.await?.iter_reachable_modules()? {
            if module
                .ident()
                .await?
                .path
                .path
                .contains(WORKFLOW_USER_BUILTIN_PREFIX)
            {
                has_user_builtins = true;
                break;
            }
        }
        if has_user_builtins {
            break;
        }
    }
    if !has_user_builtins {
        return Ok(());
    }

    // Re-check reachability with binding-usage tree-shaking enabled so a shared user module
    // whose unused sibling export imports a Node.js built-in does not trigger a false positive.
    let usage_single_graph = SingleModuleGraph::new_with_entry(
        ChunkGroupEntry::Entry {
            modules: vec![entry_module],
            heuristics: EntryHeuristics::default(),
        },
        ModuleGraphOptions {
            include_ident_strings: false,
            include_side_effects: true,
            include_mergeable: false,
            include_traced: false,
            include_binding_usage: true,
            force_activated: false,
        },
    );
    let base_usage_graph = ModuleGraph::from_graphs(vec![usage_single_graph], None);
    let binding_usage = compute_binding_usage_info(
        base_usage_graph,
        /* remove_unused_imports */ true,
        /* drop_unused_module_data */ false,
    );
    let pruned_graph =
        ModuleGraph::from_graphs(vec![usage_single_graph], Some(binding_usage)).connect();
    let pruned_ref = pruned_graph.await?;

    let mut surviving_modules = Vec::new();
    pruned_ref.traverse_edges_dfs(
        std::iter::once(entry_module),
        &mut (),
        |_, target, _| {
            surviving_modules.push(target);
            Ok(turbopack_core::module_graph::GraphTraversalAction::Continue)
        },
        |_, _, _| Ok(()),
        /* include_traced */ false,
        /* include_unused_references */ false,
    )?;

    let mut emitted: FxHashSet<(String, String)> = FxHashSet::default();
    let root = project_path.root().owned().await?;

    for module in surviving_modules {
        let path = module.ident().await?.path.clone();
        if !path.path.contains(WORKFLOW_USER_BUILTIN_PREFIX) {
            continue;
        }
        let Some(source) = *module.source().await? else {
            continue;
        };
        let FileContent::Content(file) = &*source.content().file_content().await? else {
            continue;
        };
        let Ok(text) = file.content().to_str() else {
            continue;
        };
        let Some(rest) = text.strip_prefix("/*__workflow_user_builtin:") else {
            continue;
        };
        let Some((json_str, _)) = rest.split_once("*/") else {
            continue;
        };
        let Ok(meta) = serde_json::from_str::<serde_json::Value>(json_str) else {
            continue;
        };
        let (Some(importer), Some(specifier)) = (
            meta.get("importer").and_then(|v| v.as_str()),
            meta.get("specifier").and_then(|v| v.as_str()),
        ) else {
            continue;
        };
        if emitted.insert((importer.to_string(), specifier.to_string())) {
            let importer_path = root.join(importer).unwrap_or_else(|_| project_path.clone());
            NodeJsModuleInWorkflowIssue {
                file_path: importer_path,
                specifier: RcStr::from(specifier),
            }
            .resolved_cell()
            .emit();
        }
    }
    Ok(())
}

/// Discovers all workflow, step, and custom serialization modules across the application using
/// Turbopack's native `ModuleGraph` fixpoint, then emits the single-chunk Workflow VM bundle
/// directly from the converged VM graph (avoiding any duplicate VM graph build).
#[turbo_tasks::function]
pub async fn build_workflow_bundle(
    project: ResolvedVc<Project>,
    route_module_context: ResolvedVc<ModuleAssetContext>,
    base_graph: Vc<ModuleGraph>,
) -> Result<Vc<WorkflowBundleResult>> {
    let project_path = project.project_path().owned().await?;
    let node_root = project.node_root().owned().await?;
    let vm_asset_context = project.workflow_vm_asset_context();
    let vm_chunking_context = project.workflow_vm_chunking_context();
    let route_asset_context: Vc<Box<dyn AssetContext>> = Vc::upcast(*route_module_context);
    let is_production = project.next_mode().await?.is_production();
    let should_trace = *project.should_trace().await?;

    let discovery_graph_options = ModuleGraphOptions {
        include_ident_strings: false,
        include_side_effects: false,
        include_mergeable: false,
        include_traced: false,
        include_binding_usage: false,
        force_activated: false,
    };

    let mut workflow_files: FxHashSet<FileSystemPath> = FxHashSet::default();
    let mut step_files: FxHashSet<FileSystemPath> = FxHashSet::default();
    let mut serde_files: FxHashSet<FileSystemPath> = FxHashSet::default();
    let mut merged_manifest = WorkflowModuleManifest::default();

    fn record(
        entries: Vec<ParsedWorkflowModule>,
        workflow_files: &mut FxHashSet<FileSystemPath>,
        step_files: &mut FxHashSet<FileSystemPath>,
        serde_files: &mut FxHashSet<FileSystemPath>,
        merged_manifest: &mut WorkflowModuleManifest,
    ) -> Result<bool> {
        let mut changed = false;
        for entry in entries {
            if entry.has_workflows && workflow_files.insert(entry.path.clone()) {
                changed = true;
            }
            if entry.has_steps && step_files.insert(entry.path.clone()) {
                changed = true;
            }
            if entry.has_classes && serde_files.insert(entry.path.clone()) {
                changed = true;
            }
            if let Ok(parsed) = serde_json::from_str::<WorkflowModuleManifest>(&entry.manifest_json)
            {
                merged_manifest.merge(parsed);
            }
        }
        Ok(changed)
    }

    // 1. Seed from `base_graph` AND resolve SDK built-ins (`workflow/internal/builtins`,
    //    `workflow/runtime`) concurrently.
    let (base_entries, builtins_mod, runtime_mod) = tokio::try_join!(
        collect_manifests_from_graph(base_graph),
        resolve_optional_module(
            route_asset_context,
            &project_path,
            rcstr!("workflow/internal/builtins")
        ),
        resolve_optional_module(
            route_asset_context,
            &project_path,
            rcstr!("workflow/runtime")
        ),
    )?;

    record(
        base_entries,
        &mut workflow_files,
        &mut step_files,
        &mut serde_files,
        &mut merged_manifest,
    )?;

    let sdk_seed_modules: Vec<ResolvedVc<Box<dyn Module>>> =
        builtins_mod.into_iter().chain(runtime_mod).collect();
    if !sdk_seed_modules.is_empty() {
        let sdk_graph = ModuleGraph::from_graphs(
            vec![SingleModuleGraph::new_with_entries(
                GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                    modules: sdk_seed_modules,
                    heuristics: EntryHeuristics::default(),
                }])
                .resolved_cell(),
                discovery_graph_options,
            )],
            None,
        )
        .connect();
        record(
            collect_manifests_from_graph(sdk_graph).await?,
            &mut workflow_files,
            &mut step_files,
            &mut serde_files,
            &mut merged_manifest,
        )?;
    }

    // Virtual init module imported FIRST so `globalThis.__private_workflows` exists before any
    // workflow module evaluates its top-level `globalThis.__private_workflows.set(...)` call.
    let init_path = project_path.join(".next-internal/workflow/vm-init.mjs")?;
    let init_source = VirtualSource::new_with_ident(
        AssetIdent::from_path(init_path)
            .with_modifier(rcstr!("workflow vm init"))
            .into_vc(),
        AssetContent::file(
            FileContent::Content(File::from("globalThis.__private_workflows = new Map();\n"))
                .cell(),
        ),
    );
    let init_module = vm_asset_context
        .process(Vc::upcast(init_source), ReferenceType::Undefined)
        .module()
        .to_resolved()
        .await?;

    // 2. Fixpoint across Workflow VM mode and Step mode (typically converges in 1–2 hops).
    //    We retain the latest `(vm_entry_module, vm_graph)` built for `workflow_files ∪ serde_files`
    //    so that once the fixpoint stabilizes, we chunk that exact graph without rebuilding it!
    let mut last_vm_paths: Vec<FileSystemPath> = Vec::new();
    let mut final_vm = None;

    let mut scanned_step: FxHashSet<FileSystemPath> = FxHashSet::default();
    scanned_step.extend(step_files.iter().cloned());
    scanned_step.extend(serde_files.iter().cloned());

    let mut converged = false;
    for _iteration in 0..8 {
        let mut any_progress = false;

        // 2a. Build/refresh the Workflow VM graph when `workflow_files ∪ serde_files` changed.
        let mut current_vm_paths: Vec<FileSystemPath> = workflow_files
            .union(&serde_files)
            .cloned()
            .collect();
        current_vm_paths.sort_by(|a, b| a.path.cmp(&b.path));

        if !current_vm_paths.is_empty() && current_vm_paths != last_vm_paths {
            let (entry_module, vm_graph) = build_vm_entry_and_graph(
                &project_path,
                vm_asset_context,
                init_module,
                &current_vm_paths,
                is_production,
            )
            .await?;
            if record(
                collect_manifests_from_graph(vm_graph).await?,
                &mut workflow_files,
                &mut step_files,
                &mut serde_files,
                &mut merged_manifest,
            )? {
                any_progress = true;
            }
            last_vm_paths = current_vm_paths;
            final_vm = Some((entry_module, vm_graph));
        }

        // 2b. Scan newly discovered step & serde files in Step mode.
        let mut new_step_paths: Vec<FileSystemPath> = step_files
            .union(&serde_files)
            .filter(|p| !scanned_step.contains(*p))
            .cloned()
            .collect();
        new_step_paths.sort_by(|a, b| a.path.cmp(&b.path));

        if !new_step_paths.is_empty() {
            for p in &new_step_paths {
                scanned_step.insert(p.clone());
            }
            let step_modules: Vec<ResolvedVc<Box<dyn Module>>> = new_step_paths
                .into_iter()
                .map(|path| async move {
                    route_asset_context
                        .process(
                            Vc::upcast(FileSource::new(path)),
                            ReferenceType::Entry(EntryReferenceSubType::default()),
                        )
                        .module()
                        .to_resolved()
                        .await
                })
                .try_join()
                .await?;

            let step_graph = ModuleGraph::from_graphs(
                vec![SingleModuleGraph::new_with_entries(
                    GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                        modules: step_modules,
                        heuristics: EntryHeuristics::default(),
                    }])
                    .resolved_cell(),
                    ModuleGraphOptions {
                        include_traced: should_trace && is_production,
                        ..discovery_graph_options
                    },
                )],
                None,
            )
            .connect();
            if record(
                collect_manifests_from_graph(step_graph).await?,
                &mut workflow_files,
                &mut step_files,
                &mut serde_files,
                &mut merged_manifest,
            )? {
                any_progress = true;
            }
        }

        if !any_progress {
            converged = true;
            break;
        }
    }

    if !converged {
        WorkflowFixpointIncompleteIssue {
            file_path: project_path.clone(),
        }
        .resolved_cell()
        .emit();
    }

    // 3. Emit the single-chunk Workflow VM bundle directly from the converged `final_vm` graph.
    let vm_code: RcStr = if let Some((entry_module, vm_graph)) = final_vm {
        // Report build errors only for user-code Node.js/Bun built-in imports that survived
        // dead-code elimination & binding-usage tree-shaking in the final VM graph.
        emit_surviving_user_builtin_issues(entry_module, vm_graph, &project_path).await?;

        let EntryChunkGroupResult { asset, .. } = *vm_chunking_context
            .entry_chunk_group(
                node_root.join("workflow-vm-bundle.js")?,
                ChunkGroupKey::Entry(vec![entry_module]),
                vm_graph,
                OutputAssets::empty(),
                OutputAssets::empty(),
                AvailabilityInfo::root(),
            )
            .await?;

        let FileContent::Content(file) = &*asset.content().file_content().await? else {
            anyhow::bail!("Workflow VM bundle asset produced no file content");
        };
        let text = file
            .content()
            .to_str()
            .context("Workflow VM bundle output must be valid UTF-8")?;

        // In development mode, append an inline source map so stack traces thrown inside
        // `vm.runInContext()` map back to the original TypeScript/JavaScript source lines.
        if !is_production
            && let Some(generate_sm) =
                ResolvedVc::try_sidecast::<Box<dyn GenerateSourceMap>>(asset)
            && let FileContent::Content(sm_file) = &*generate_sm
                .generate_source_map(SourceMapType::Full)
                .await?
        {
            let sm_bytes = sm_file.content().to_bytes();
            if !sm_bytes.is_empty() {
                let encoded = BASE64_STANDARD.encode(&sm_bytes);
                format!(
                    "{text}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,{encoded}\n"
                )
                .into()
            } else {
                RcStr::from(&*text)
            }
        } else {
            RcStr::from(&*text)
        }
    } else {
        rcstr!("globalThis.__private_workflows = new Map();\n")
    };

    let mut step_files_sorted: Vec<FileSystemPath> = step_files.into_iter().collect();
    step_files_sorted.sort_by(|a, b| a.path.cmp(&b.path));

    let mut serde_files_sorted: Vec<FileSystemPath> = serde_files.into_iter().collect();
    serde_files_sorted.sort_by(|a, b| a.path.cmp(&b.path));

    let manifest_json: RcStr = serde_json::to_string_pretty(&merged_manifest)?.into();
    let vm_hash = turbo_tasks_hash::hash_xxh3_hash64(vm_code.as_bytes());
    let vm_bundle_rel_path: RcStr = format!("server/chunks/workflow-vm-{vm_hash:016x}.js").into();

    Ok(WorkflowBundleResult {
        step_files: step_files_sorted,
        serde_files: serde_files_sorted,
        manifest_json,
        vm_code,
        vm_bundle_rel_path,
    }
    .cell())
}

/// Generates the virtual App Route handler source for `<prefix>/.well-known/workflow/v1/flow`.
#[turbo_tasks::function]
pub async fn create_workflow_flow_route_source(
    project: ResolvedVc<Project>,
    bundle: Vc<WorkflowBundleResult>,
) -> Result<Vc<Box<dyn Source>>> {
    let project_path = project.project_path().owned().await?;
    let next_config = project.next_config();
    let base_path = next_config.base_path().owned().await?.unwrap_or_default();
    let route_prefix = next_config.workflows_route_prefix().owned().await?;
    let workflow_base_path = format!("{base_path}{route_prefix}");
    let queue_namespace = project
        .env()
        .read(rcstr!("WORKFLOW_QUEUE_NAMESPACE"))
        .owned()
        .await?;

    let bundle = bundle.await?;

    let route_dir = project_path.join(".next-internal/workflow/flow")?;
    let route_path = route_dir.join("route.mjs")?;

    let mut code = String::new();
    code.push_str("import { readFileSync } from 'node:fs';\n");
    code.push_str("import { resolve } from 'node:path';\n");
    code.push_str("import 'workflow/internal/builtins';\n");

    let mut seen: FxHashSet<FileSystemPath> = FxHashSet::default();
    let mut namespaces: Vec<String> = Vec::new();
    for path in bundle.step_files.iter().chain(bundle.serde_files.iter()) {
        if !seen.insert(path.clone()) {
            continue;
        }
        if path.path.ends_with("/internal/builtins.js")
            || path.path.ends_with("/internal/builtins.mjs")
        {
            continue;
        }
        let Some(rel) = route_dir.get_relative_path_to(path) else {
            continue;
        };
        let specifier = if rel.starts_with('.') {
            rel.to_string()
        } else {
            format!("./{rel}")
        };
        let ns = format!("__wf_reg_{}", namespaces.len());
        code.push_str(&format!(
            "import * as {ns} from {};\n",
            serde_json::to_string(&specifier)?
        ));
        namespaces.push(ns);
    }

    code.push_str("import { workflowEntrypoint } from 'workflow/runtime';\n\n");
    code.push_str("export const dynamic = 'force-dynamic';\n");
    code.push_str("const workflowRouteModuleBodyStartedAt = Date.now();\n");
    if !namespaces.is_empty() {
        code.push_str(&format!("void [{}];\n", namespaces.join(", ")));
    }
    code.push_str(&format!(
        "const workflowCode = readFileSync(/* turbopackIgnore: true */ resolve(__turbopack_runtime_root__, {}), 'utf8');\n",
        serde_json::to_string(bundle.vm_bundle_rel_path.as_str())?
    ));

    let mut opt_fields = Vec::new();
    if let Some(ns) = queue_namespace.as_deref()
        && !ns.is_empty()
    {
        opt_fields.push(format!("namespace: {}", serde_json::to_string(ns)?));
    }
    opt_fields.push(format!(
        "basePath: {}",
        serde_json::to_string(&workflow_base_path)?
    ));
    opt_fields.push("routeModuleBodyStartedAt: workflowRouteModuleBodyStartedAt".to_string());
    let options_str = format!("{{ {} }}", opt_fields.join(", "));

    code.push_str(&format!(
        "export const POST = workflowEntrypoint(workflowCode, {options_str});\n"
    ));
    code.push_str("export const GET = POST;\n");
    code.push_str("export const HEAD = POST;\n");
    code.push_str("export const OPTIONS = POST;\n");

    let source = VirtualSource::new_with_ident(
        AssetIdent::from_path(route_path)
            .with_modifier(rcstr!("next workflow flow route"))
            .into_vc(),
        AssetContent::file(FileContent::Content(File::from(code)).cell()),
    );
    Ok(Vc::upcast(source))
}

/// Generates the virtual App Route handler source for `<prefix>/.well-known/workflow/v1/webhook/[token]`.
#[turbo_tasks::function]
pub async fn create_workflow_webhook_route_source(
    project_path: FileSystemPath,
) -> Result<Vc<Box<dyn Source>>> {
    let route_path = project_path.join(".next-internal/workflow/webhook/route.mjs")?;
    let code = r#"import { resumeWebhook } from 'workflow/api';

export const dynamic = 'force-dynamic';

async function handler(request) {
  const url = new URL(request.url);
  const pathParts = url.pathname.split('/');
  let token;
  try {
    token = decodeURIComponent(pathParts[pathParts.length - 1]);
  } catch {
    return new Response('Invalid token', { status: 400 });
  }

  if (!token) {
    return new Response('Missing token', { status: 400 });
  }

  try {
    return await resumeWebhook(token, request);
  } catch (error) {
    console.error('Error during resumeWebhook', error);
    return new Response(null, { status: 404 });
  }
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
export const HEAD = handler;
export const OPTIONS = handler;
"#;

    let source = VirtualSource::new_with_ident(
        AssetIdent::from_path(route_path)
            .with_modifier(rcstr!("next workflow webhook route"))
            .into_vc(),
        AssetContent::file(FileContent::Content(File::from(code)).cell()),
    );
    Ok(Vc::upcast(source))
}

/// Emits `.next/server/chunks/workflow-vm-<hash>.js` as a first-class Turbopack output asset
/// read from disk by the virtual flow route via `__turbopack_runtime_root__`.
#[turbo_tasks::function]
pub async fn create_workflow_vm_bundle_asset(
    node_root: FileSystemPath,
    bundle: Vc<WorkflowBundleResult>,
) -> Result<Vc<VirtualOutputAsset>> {
    let bundle = bundle.await?;
    let asset_path = node_root.join(&bundle.vm_bundle_rel_path)?;
    Ok(VirtualOutputAsset::new(
        asset_path,
        AssetContent::file(FileContent::Content(File::from(bundle.vm_code.clone())).cell()),
    ))
}

/// Emits `.next/diagnostics/workflows-manifest.json` from the discovered workflow manifest.
#[turbo_tasks::function]
pub async fn create_workflows_manifest_asset(
    node_root: FileSystemPath,
    bundle: Vc<WorkflowBundleResult>,
) -> Result<Vc<VirtualOutputAsset>> {
    let bundle = bundle.await?;
    let manifest_path = node_root.join("diagnostics/workflows-manifest.json")?;
    Ok(VirtualOutputAsset::new(
        manifest_path,
        AssetContent::file(FileContent::Content(File::from(bundle.manifest_json.clone())).cell()),
    ))
}

#[turbo_tasks::value(shared)]
struct WorkflowFixpointIncompleteIssue {
    file_path: FileSystemPath,
}

#[async_trait::async_trait]
#[turbo_tasks::value_impl]
impl turbopack_core::issue::Issue for WorkflowFixpointIncompleteIssue {
    async fn title(&self) -> Result<turbopack_core::issue::StyledString> {
        Ok(turbopack_core::issue::StyledString::Text(rcstr!(
            "Workflow discovery did not converge within the maximum iteration limit"
        )))
    }

    async fn description(&self) -> Result<Option<turbopack_core::issue::StyledString>> {
        Ok(Some(turbopack_core::issue::StyledString::Text(rcstr!(
            "Step/Workflow dependency discovery exceeded 8 alternating fixpoint rounds. \
             Some nested workflows or steps may not be registered."
        ))))
    }

    fn severity(&self) -> turbopack_core::issue::IssueSeverity {
        turbopack_core::issue::IssueSeverity::Error
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.file_path.clone())
    }

    fn stage(&self) -> turbopack_core::issue::IssueStage {
        turbopack_core::issue::IssueStage::ProcessModule
    }
}
