use anyhow::Result;
use async_trait::async_trait;
use bincode::{Decode, Encode};
pub use next_custom_transforms::transforms::workflows::{
    WorkflowModuleManifest, may_contain_workflow_syntax, parse_workflow_manifest,
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{File, FileContent, FileSystemPath, glob::Glob};
use turbopack::module_options::{EcmascriptOptionsContext, ModuleOptionsContext};
use turbopack_browser::{BrowserChunkingContext, CurrentChunkMethod};
use turbopack_core::{
    asset::AssetContent,
    chunk::{AssetSuffix, ChunkingContext, UnusedReferences, chunk_id_strategy::ModuleIdStrategy},
    compile_time_info::CompileTimeInfo,
    environment::{EdgeWorkerEnvironment, Environment, ExecutionEnvironment, NodeJsVersion},
    issue::{Issue, IssueSeverity, IssueStage, StyledString},
    module_graph::binding_usage_info::BindingUsageInfo,
    reference_type::ReferenceType,
    resolve::{
        ResolveResult, ResolveResultOption,
        parse::Request,
        plugin::{BeforeResolvePlugin, BeforeResolvePluginCondition},
    },
    source_map::{OptionSourceMapType, SourceMapGenerationOptions},
    virtual_source::VirtualSource,
};
use turbopack_ecmascript_runtime::RuntimeType;
use turbopack_resolve::resolve_options_context::{ResolveOptionsContext, TsConfigHandling};

use crate::{
    mode::NextMode,
    next_config::NextConfig,
    next_shared::transforms::{WorkflowTransformMode, get_next_workflows_transform_rule},
    transform_options::{
        get_decorators_transform_options, get_jsx_transform_options,
        get_typescript_transform_options,
    },
    util::{foreign_code_context_condition, minify_emit_options},
};

/// Bare Node.js built-in root names (without `node:` prefix) intercepted inside the
/// sandboxed Workflow VM bundle. `node:*` and `bun:*` specifiers are matched directly
/// by prefix.
const NODE_BUILTIN_ROOTS: &[&str] = &[
    "assert",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "diagnostics_channel",
    "dns",
    "domain",
    "events",
    "fs",
    "http",
    "http2",
    "https",
    "inspector",
    "module",
    "net",
    "os",
    "path",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "repl",
    "sqlite",
    "stream",
    "string_decoder",
    "sys",
    "test",
    "timers",
    "tls",
    "trace_events",
    "tty",
    "url",
    "util",
    "v8",
    "vm",
    "wasi",
    "worker_threads",
    "zlib",
];

fn is_node_or_bun_builtin(specifier: &str) -> bool {
    if specifier == "bun" || specifier.starts_with("bun:") || specifier.starts_with("node:") {
        return true;
    }
    let root = specifier.split('/').next().unwrap_or(specifier);
    NODE_BUILTIN_ROOTS.binary_search(&root).is_ok()
}

/// Virtual path prefix for Node.js/Bun built-in stubs imported directly by user workflow code.
/// Modules under this prefix carry their `(importer, specifier)` metadata in a leading comment
/// so the bundler emits [`NodeJsModuleInWorkflowIssue`] only when the import survives
/// tree-shaking in the final Workflow VM graph.
pub const WORKFLOW_USER_BUILTIN_PREFIX: &str = ".next-internal/workflow/user-builtin/";

#[turbo_tasks::value]
struct WorkflowBuiltinResolvePlugin {
    project_path: FileSystemPath,
}

#[turbo_tasks::value_impl]
impl WorkflowBuiltinResolvePlugin {
    #[turbo_tasks::function]
    pub fn new(project_path: FileSystemPath) -> Vc<Self> {
        WorkflowBuiltinResolvePlugin { project_path }.cell()
    }
}

#[turbo_tasks::value_impl]
impl BeforeResolvePlugin for WorkflowBuiltinResolvePlugin {
    #[turbo_tasks::plain_function]
    fn before_resolve_condition(&self) -> Vc<BeforeResolvePluginCondition> {
        // Use a request glob rather than `from_modules`, because `node:*` and `bun:*`
        // parse as `Request::Uri` rather than `Request::Module`.
        let mut patterns = vec![
            "server-only".to_string(),
            "client-only".to_string(),
            "node:**".to_string(),
            "bun".to_string(),
            "bun:**".to_string(),
        ];
        for root in NODE_BUILTIN_ROOTS {
            patterns.push((*root).to_string());
            patterns.push(format!("{root}/**"));
        }
        let glob_str: RcStr = format!("{{{}}}", patterns.join(",")).into();
        BeforeResolvePluginCondition::from_request_glob(Glob::new(glob_str, Default::default()))
    }

    #[turbo_tasks::function]
    async fn before_resolve(
        &self,
        lookup_path: FileSystemPath,
        _reference_type: ReferenceType,
        request: Vc<Request>,
    ) -> Result<Vc<ResolveResultOption>> {
        let Some(specifier) = request.await?.request() else {
            return Ok(ResolveResultOption::none());
        };

        // Pseudo-packages `server-only` and `client-only` become empty modules in the workflow VM.
        if specifier == "server-only" || specifier == "client-only" {
            let virtual_path = self
                .project_path
                .join(&format!(".next-internal/workflow/pseudo/{specifier}.js"))?;
            let source = VirtualSource::new(
                virtual_path,
                AssetContent::file(FileContent::Content(File::from("export {};\n")).cell()),
            );
            return Ok(ResolveResultOption::some(
                ResolveResult::source(ResolvedVc::upcast(source.to_resolved().await?)).cell(),
            ));
        }

        if !is_node_or_bun_builtin(&specifier) {
            return Ok(ResolveResultOption::none());
        }

        let lookup_str = lookup_path.path.as_str();
        let is_from_node_modules =
            lookup_str.starts_with("node_modules/") || lookup_str.contains("/node_modules/");
        let is_internal = lookup_str.contains(".next-internal/workflow/");

        // Replace with a tree-shakeable stand-in CommonJS Proxy module so that:
        // 1. Dependencies that conditionally import Node built-ins still load in the VM without
        //    throwing `ReferenceError: require is not defined`.
        // 2. Calling any property throws a descriptive `NodeJsModuleInWorkflowError`.
        // 3. Direct user-code imports get a unique path under `WORKFLOW_USER_BUILTIN_PREFIX`
        //    encoding the importer & specifier so `build_workflow_bundle` emits
        //    `NodeJsModuleInWorkflowIssue` only if the import survives tree-shaking.
        let sanitized: String = specifier
            .chars()
            .map(|c| match c {
                'a'..='z' | 'A'..='Z' | '0'..='9' | '_' | '-' => c,
                _ => '_',
            })
            .collect();
        let (virtual_path, stub_source) = if !is_from_node_modules && !is_internal {
            let importer_sanitized: String = lookup_str
                .chars()
                .map(|c| match c {
                    'a'..='z' | 'A'..='Z' | '0'..='9' | '_' | '-' => c,
                    _ => '_',
                })
                .collect();
            let meta = serde_json::json!({
                "importer": lookup_str,
                "specifier": specifier.as_str(),
            });
            let path = self.project_path.join(&format!(
                "{WORKFLOW_USER_BUILTIN_PREFIX}{importer_sanitized}__{sanitized}.cjs"
            ))?;
            let src = format!(
                "/*__workflow_user_builtin:{meta}*/\n{}",
                create_unavailable_builtin_source(&specifier)
            );
            (path, src)
        } else {
            let path = self.project_path.join(&format!(
                ".next-internal/workflow/unavailable-builtin/{sanitized}.cjs"
            ))?;
            (path, create_unavailable_builtin_source(&specifier))
        };

        let source = VirtualSource::new(
            virtual_path,
            AssetContent::file(FileContent::Content(File::from(stub_source)).cell()),
        );
        Ok(ResolveResultOption::some(
            ResolveResult::source(ResolvedVc::upcast(source.to_resolved().await?)).cell(),
        ))
    }
}

fn create_unavailable_builtin_source(specifier: &str) -> String {
    let runtime_label = if specifier == "bun" || specifier.starts_with("bun:") {
        "Bun"
    } else {
        "Node.js"
    };
    let message = format!(
        "\"{specifier}\" is a {runtime_label} module, and {runtime_label} modules are not \
         available in workflow functions. Move the code that calls it into a \"use step\" \
         function."
    );
    let specifier_json = serde_json::to_string(specifier).unwrap_or_else(|_| "\"\"".to_string());
    let message_json = serde_json::to_string(&message).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#""use strict";
var specifier = {specifier_json};
var message = {message_json};
function fail(path) {{
  var error = new Error("Cannot use " + path + ": " + message);
  error.name = "NodeJsModuleInWorkflowError";
  throw error;
}}
function unavailable(path) {{
  var target = function () {{}};
  return new Proxy(target, {{
    apply: function () {{ return fail(path); }},
    construct: function () {{ return fail(path); }},
    get: function (target, key, receiver) {{
      if (typeof key !== "string" || key in target) return Reflect.get(target, key, receiver);
      if (key === "then" || key === "__esModule") return undefined;
      return unavailable(path + "." + key);
    }},
  }});
}}
module.exports = unavailable(specifier);
"#
    )
}

#[turbo_tasks::value(shared)]
pub struct NodeJsModuleInWorkflowIssue {
    pub file_path: FileSystemPath,
    pub specifier: RcStr,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for NodeJsModuleInWorkflowIssue {
    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(
            format!(
                "Node.js module \"{}\" cannot be used inside a \"use workflow\" function",
                self.specifier
            )
            .into(),
        ))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let runtime_label = if self.specifier == "bun" || self.specifier.starts_with("bun:") {
            "Bun"
        } else {
            "Node.js"
        };
        Ok(Some(StyledString::Text(
            format!(
                "You are attempting to use \"{}\" which is a {runtime_label} module. \
                 {runtime_label} modules are not available in workflow functions. Move this code \
                 into a \"use step\" function.",
                self.specifier
            )
            .into(),
        )))
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.file_path.clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Resolve
    }
}

#[turbo_tasks::function]
pub async fn get_workflow_vm_compile_time_info(
    node_version: ResolvedVc<NodeJsVersion>,
    import_meta_env_base_url: RcStr,
) -> Result<Vc<CompileTimeInfo>> {
    // EdgeWorker environment uses `ChunkLoading::None`, selecting Turbopack's self-contained
    // single-chunk runtime (zero DOM, zero `require`, synchronous instantiation on `globalThis`).
    CompileTimeInfo::builder(
        Environment::new(ExecutionEnvironment::EdgeWorker(
            EdgeWorkerEnvironment { node_version }.resolved_cell(),
        ))
        .to_resolved()
        .await?,
    )
    .import_meta_env_base_url(import_meta_env_base_url)
    .cell()
    .await
}

#[turbo_tasks::function]
pub async fn get_workflow_vm_resolve_options_context(
    project_path: FileSystemPath,
    next_config: Vc<NextConfig>,
) -> Result<Vc<ResolveOptionsContext>> {
    let builtin_plugin = ResolvedVc::upcast(
        WorkflowBuiltinResolvePlugin::new(project_path.clone())
            .to_resolved()
            .await?,
    );

    let custom_conditions = vec![
        rcstr!("workflow"),
        rcstr!("import"),
        rcstr!("module"),
        rcstr!("default"),
    ];

    let base_resolve_options = ResolveOptionsContext {
        enable_node_modules: Some(project_path.root().owned().await?),
        enable_node_native_modules: false,
        enable_edge_node_externals: false,
        custom_conditions,
        module: true,
        browser: false,
        server_relative_root: Some(project_path.clone()),
        before_resolve_plugins: vec![builtin_plugin],
        ..Default::default()
    };

    let tsconfig_path = next_config.typescript_tsconfig_path().await?;
    let tsconfig_path = project_path.join(tsconfig_path.as_deref().unwrap_or("tsconfig.json"))?;

    Ok(ResolveOptionsContext {
        enable_typescript: true,
        enable_react: true,
        enable_mjs_extension: true,
        custom_extensions: next_config.resolve_extension().owned().await?,
        tsconfig_path: TsConfigHandling::Fixed(tsconfig_path),
        rules: vec![(
            foreign_code_context_condition(next_config, project_path).await?,
            base_resolve_options.clone().resolved_cell(),
        )],
        ..base_resolve_options
    }
    .cell())
}

#[turbo_tasks::function]
pub async fn get_workflow_vm_module_options_context(
    project_path: FileSystemPath,
    mode: Vc<NextMode>,
    next_config: Vc<NextConfig>,
    environment: ResolvedVc<Environment>,
    source_map_generation_options: Vc<SourceMapGenerationOptions>,
) -> Result<Vc<ModuleOptionsContext>> {
    let mdx_rs = next_config.mdx_rs().await?.is_some();
    let workflow_rule = get_next_workflows_transform_rule(
        project_path.clone(),
        WorkflowTransformMode::Workflow,
        mdx_rs,
    )
    .await?;

    let tsconfig_path = next_config
        .typescript_tsconfig_path()
        .await?
        .as_ref()
        .map(|p| project_path.join(p))
        .transpose()?;
    let tsconfig = get_typescript_transform_options(project_path.clone(), tsconfig_path.clone())
        .to_resolved()
        .await?;
    let decorators_options =
        get_decorators_transform_options(project_path.clone(), tsconfig_path.clone());
    let jsx_runtime_options = get_jsx_transform_options(
        project_path.clone(),
        mode,
        None,
        false,
        next_config,
        tsconfig_path,
    )
    .to_resolved()
    .await?;

    let source_map_generation_options = *source_map_generation_options.await?;

    let ecmascript_options = EcmascriptOptionsContext {
        enable_typeof_window_inlining: None,
        enable_jsx: Some(jsx_runtime_options),
        ignore_dynamic_requests: true,
        enable_typescript_transform: Some(tsconfig),
        enable_decorators: Some(decorators_options.to_resolved().await?),
        infer_module_side_effects: true,
        cjs_tree_shaking: true,
        source_map_generation_options,
        ..Default::default()
    };

    let foreign_code_context = ModuleOptionsContext {
        ecmascript: EcmascriptOptionsContext {
            enable_typeof_window_inlining: None,
            ignore_dynamic_requests: true,
            infer_module_side_effects: true,
            cjs_tree_shaking: true,
            source_map_generation_options,
            ..Default::default()
        },
        module_rules: vec![workflow_rule.clone()],
        environment: Some(environment),
        ..Default::default()
    };

    let user_builtin_side_effect_free =
        Glob::new(rcstr!("**/.next-internal/workflow/user-builtin/**"), Default::default())
            .to_resolved()
            .await?;

    Ok(ModuleOptionsContext {
        ecmascript: ecmascript_options,
        module_rules: vec![workflow_rule],
        environment: Some(environment),
        side_effect_free_packages: Some(user_builtin_side_effect_free),
        rules: vec![(
            foreign_code_context_condition(next_config, project_path).await?,
            foreign_code_context.resolved_cell(),
        )],
        ..Default::default()
    }
    .cell())
}

#[turbo_tasks::task_input(contains_unresolved_vcs)]
#[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub struct WorkflowVmChunkingContextOptions {
    pub root_path: FileSystemPath,
    pub output_root: FileSystemPath,
    pub output_root_to_root_path: RcStr,
    pub environment: Vc<Environment>,
    pub minify: Vc<bool>,
    pub eapi/or_source_map_type: Vc<OptionSourceMapType>,
    pub source_map_generation_options: Vc<SourceMapGenerationOptions>,
    pub no_mangling: Vc<bool>,
    pub hash_salt: ResolvedVc<RcStr>,
    pub module_merging: bool,
    pub module_id_strategy: Option<ResolvedVc<ModuleIdStrategy>>,
    pub export_usage: Option<ResolvedVc<BindingUsageInfo>>,
    pub unused_references: Option<ResolvedVc<UnusedReferences>>,
}

#[turbo_tasks::function]
pub async fn get_workflow_vm_chunking_context(
    options: WorkflowVmChunkingContextOptions,
) -> Result<Vc<Box<dyn ChunkingContext>>> {
    let WorkflowVmChunkingContextOptions {
        root_path,
        output_root,
        output_root_to_root_path,
        environment,
        minify,
        eapi/or_source_map_type,
        source_map_generation_options,
        no_mangling,
        hash_salt,
        module_merging,
        module_id_strategy,
        export_usage,
        unused_references,
    } = options;

    // Always use `RuntimeType::Production` so the workflow VM bundle has no HMR client
    // machinery and evaluates synchronously as a single self-contained script inside
    // Node `vm.runInContext` / QuickJS.
    let mut builder = BrowserChunkingContext::builder(
        root_path,
        output_root.clone(),
        output_root_to_root_path,
        output_root.clone(),
        output_root.join("workflow-vm-chunks")?,
        output_root.join("workflow-vm-media")?,
        environment.to_resolved().await?,
        RuntimeType::Production,
    )
    .current_chunk_method(CurrentChunkMethod::StringLiteral)
    .asset_suffix(AssetSuffix::None.resolved_cell())
    .emit_options(minify_emit_options(minify, no_mangling, false).await?)
    .emit/or_source_map_type(*emit/or_source_map_type.await?)
    .source_map_generation_options(*source_map_generation_options.await?)
    .hash_salt(hash_salt)
    .module_merging(module_merging)
    .export_usage(export_usage);

    if let Some(module_id_strategy) = module_id_strategy {
        builder = builder.module_id_strategy(module_id_strategy);
    }
    if let Some(unused_references) = unused_references {
        builder = builder.unused_references(unused_references);
    }

    let builder = builder.single_chunk().await?;

    Ok(Vc::upcast(builder.build()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_builtin_roots_is_sorted_and_unique() {
        for pair in NODE_BUILTIN_ROOTS.windows(2) {
            assert!(
                pair[0] < pair[1],
                "NODE_BUILTIN_ROOTS must remain strictly sorted for binary_search: {:?} >= {:?}",
                pair[0],
                pair[1]
            );
        }
        assert!(is_node_or_bun_builtin("fs"));
        assert!(is_node_or_bun_builtin("fs/promises"));
        assert!(is_node_or_bun_builtin("node:crypto"));
        assert!(is_node_or_bun_builtin("bun:sqlite"));
        assert!(!is_node_or_bun_builtin("workflow"));
    }
}
