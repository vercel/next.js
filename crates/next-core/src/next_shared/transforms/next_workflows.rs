use std::collections::HashSet;

use anyhow::Result;
use async_trait::async_trait;
use bincode::{Decode, Encode};
use next_custom_transforms::transforms::workflows::{
    StepTransform, TransformMode, may_contain_workflow_syntax, parse_workflow_manifest,
};
use serde::Deserialize;
use swc_core::{
    common::SyntaxContext,
    ecma::{
        ast::{Ident, Program},
        transforms::base::resolver,
        visit::{VisitMut, VisitMutWith},
    },
};
use turbo_rcstr::RcStr;
use turbo_tasks::{NonLocalValue, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack::module_options::{ModuleRule, ModuleRuleEffect, RuleCondition};
use turbopack_core::reference_type::ReferenceTypeCondition;
use turbopack_ecmascript::{
    CustomTransformer, EcmascriptInputTransform, TransformContext, TransformPlugin,
};

use super::EcmascriptTransformStage;

#[turbo_tasks::task_input]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub enum WorkflowTransformMode {
    Step,
    Workflow,
}

impl From<WorkflowTransformMode> for TransformMode {
    fn from(mode: WorkflowTransformMode) -> Self {
        match mode {
            WorkflowTransformMode::Step => TransformMode::Step,
            WorkflowTransformMode::Workflow => TransformMode::Workflow,
        }
    }
}

/// Returns a Turbopack [`ModuleRule`] that applies the native Rust Vercel Workflow
/// transform (`"use workflow"`, `"use step"`, and `@workflow/serde` class registration).
pub async fn get_next_workflows_transform_rule(
    project_path: FileSystemPath,
    mode: WorkflowTransformMode,
    enable_mdx_rs: bool,
) -> Result<ModuleRule> {
    let transformer = next_workflows_transform_plugin(project_path, mode)
        .to_resolved()
        .await?;
    let transform = EcmascriptInputTransform::Plugin(transformer);

    let mut ext_conditions = vec![
        RuleCondition::ResourcePathEndsWith(".js".to_string()),
        RuleCondition::ResourcePathEndsWith(".jsx".to_string()),
        RuleCondition::All(vec![
            RuleCondition::ResourcePathEndsWith(".ts".to_string()),
            RuleCondition::Not(Box::new(RuleCondition::ResourcePathEndsWith(
                ".d.ts".to_string(),
            ))),
        ]),
        RuleCondition::ResourcePathEndsWith(".tsx".to_string()),
        RuleCondition::ResourcePathEndsWith(".mjs".to_string()),
        RuleCondition::ResourcePathEndsWith(".cjs".to_string()),
        RuleCondition::All(vec![
            RuleCondition::ResourcePathEndsWith(".mts".to_string()),
            RuleCondition::Not(Box::new(RuleCondition::ResourcePathEndsWith(
                ".d.mts".to_string(),
            ))),
        ]),
        RuleCondition::All(vec![
            RuleCondition::ResourcePathEndsWith(".cts".to_string()),
            RuleCondition::Not(Box::new(RuleCondition::ResourcePathEndsWith(
                ".d.cts".to_string(),
            ))),
        ]),
        RuleCondition::ContentTypeStartsWith("application/javascript".to_string()),
        RuleCondition::ContentTypeStartsWith("text/javascript".to_string()),
    ];
    if enable_mdx_rs {
        ext_conditions.push(RuleCondition::ResourcePathEndsWith(".md".to_string()));
        ext_conditions.push(RuleCondition::ResourcePathEndsWith(".mdx".to_string()));
        ext_conditions.push(RuleCondition::ContentTypeStartsWith(
            "text/markdown".to_string(),
        ));
    }

    let condition = RuleCondition::all(vec![
        RuleCondition::not(RuleCondition::ReferenceType(ReferenceTypeCondition::Url(
            None,
        ))),
        RuleCondition::any(ext_conditions),
    ]);

    let (preprocess, main, postprocess) = match EcmascriptTransformStage::Preprocess {
        EcmascriptTransformStage::Preprocess => (vec![transform], vec![], vec![]),
        EcmascriptTransformStage::Main => (vec![], vec![transform], vec![]),
        EcmascriptTransformStage::Postprocess => (vec![], vec![], vec![transform]),
    };

    Ok(ModuleRule::new(
        condition,
        vec![ModuleRuleEffect::ExtendEcmascriptTransforms {
            preprocess: turbo_tasks::ResolvedVc::cell(preprocess.into_boxed_slice()),
            main: turbo_tasks::ResolvedVc::cell(main.into_boxed_slice()),
            postprocess: turbo_tasks::ResolvedVc::cell(postprocess.into_boxed_slice()),
        }],
    ))
}

#[turbo_tasks::function]
fn next_workflows_transform_plugin(
    project_path: FileSystemPath,
    mode: WorkflowTransformMode,
) -> Vc<TransformPlugin> {
    Vc::cell(
        Box::new(NextWorkflows { project_path, mode }) as Box<dyn CustomTransformer + Send + Sync>
    )
}

#[derive(Debug)]
struct NextWorkflows {
    project_path: FileSystemPath,
    mode: WorkflowTransformMode,
}

#[async_trait]
impl CustomTransformer for NextWorkflows {
    #[tracing::instrument(level = tracing::Level::TRACE, name = "next_workflows", skip_all)]
    async fn transform(&self, program: &mut Program, ctx: &TransformContext<'_>) -> Result<()> {
        // Skip internal generated workflow entrypoints/routes.
        if ctx.file_path_str.contains(".next-internal/workflow/")
            || ctx.file_path_str.contains(".well-known/workflow/v1/")
        {
            return Ok(());
        }

        // Fast byte-level pre-check: 99%+ of modules have no workflow directives or serde
        // markers and return immediately without walking the AST or reading package.json.
        if !may_contain_workflow_syntax(ctx.source_text) {
            return Ok(());
        }

        let relative_filename = relative_filename_for_workflow(&ctx.file_path, &self.project_path);
        let module_specifier =
            resolve_workflow_module_specifier(ctx.file_path.clone(), self.project_path.clone())
                .owned()
                .await?
                .map(|s| s.to_string());

        let mut visitor = StepTransform::new(self.mode.into(), relative_filename, module_specifier);
        program.visit_mut_with(&mut visitor);

        // Only re-run `resolver` when `StepTransform` actually transformed the module
        // (emitted a `/**__internal_workflows...*/` manifest). Files that merely mention
        // `"use step"` in a string/comment stay untouched and keep their existing marks.
        if parse_workflow_manifest(program).is_some() {
            struct ResetSyntaxContext;
            impl VisitMut for ResetSyntaxContext {
                fn visit_mut_ident(&mut self, ident: &mut Ident) {
                    ident.ctxt = SyntaxContext::empty();
                }
            }
            let is_typescript = ctx.file_path_str.ends_with(".ts")
                || ctx.file_path_str.ends_with(".tsx")
                || ctx.file_path_str.ends_with(".mts")
                || ctx.file_path_str.ends_with(".cts");
            program.visit_mut_with(&mut ResetSyntaxContext);
            program.visit_mut_with(&mut resolver(
                ctx.unresolved_mark,
                ctx.top_level_mark,
                is_typescript,
            ));
        }

        Ok(())
    }
}

/// Computes the relative filename passed to `StepTransform`, matching `@workflow/next/loader`'s
/// `getRelativeFilenameForSwc`.
pub fn relative_filename_for_workflow(
    file_path: &FileSystemPath,
    project_path: &FileSystemPath,
) -> String {
    if let Some(rel) = project_path.get_path_to(file_path) {
        return rel.to_string();
    }
    if let Some(rel) = project_path.get_relative_path_to(file_path) {
        let stripped = rel
            .trim_start_matches("./")
            .split('/')
            .filter(|part| *part != "..")
            .collect::<Vec<_>>()
            .join("/");
        if !stripped.is_empty() {
            return stripped;
        }
    }
    file_path.path.to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
struct PackageManifestInfo {
    name: RcStr,
    version: RcStr,
    dir: FileSystemPath,
    exports_json: Option<RcStr>,
    main: Option<RcStr>,
    module: Option<RcStr>,
}

#[turbo_tasks::value(transparent)]
struct OptionPackageManifestInfo(Option<PackageManifestInfo>);

#[derive(Deserialize)]
struct RawPackageJson {
    name: Option<String>,
    version: Option<String>,
    exports: Option<serde_json::Value>,
    main: Option<String>,
    module: Option<String>,
}

#[derive(Deserialize)]
struct RawProjectDepsPackageJson {
    dependencies: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(rename = "devDependencies")]
    dev_dependencies: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(rename = "peerDependencies")]
    peer_dependencies: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(rename = "optionalDependencies")]
    optional_dependencies: Option<serde_json::Map<String, serde_json::Value>>,
}

#[turbo_tasks::value(transparent)]
struct ProjectDependencyNames(Vec<RcStr>);

#[turbo_tasks::function]
async fn project_dependency_names(
    project_path: FileSystemPath,
) -> Result<Vc<ProjectDependencyNames>> {
    let pkg_path = project_path.join("package.json")?;
    let FileContent::Content(file) = &*pkg_path.read().await? else {
        return Ok(Vc::cell(Vec::new()));
    };
    let Ok(text) = file.content().to_str() else {
        return Ok(Vc::cell(Vec::new()));
    };
    let Ok(parsed) = serde_json::from_str::<RawProjectDepsPackageJson>(&text) else {
        return Ok(Vc::cell(Vec::new()));
    };

    let mut names: Vec<RcStr> = Vec::new();
    for map in [
        parsed.dependencies,
        parsed.dev_dependencies,
        parsed.peer_dependencies,
        parsed.optional_dependencies,
    ]
    .into_iter()
    .flatten()
    {
        for key in map.keys() {
            names.push(key.as_str().into());
        }
    }
    names.sort_unstable();
    names.dedup();
    Ok(Vc::cell(names))
}

#[turbo_tasks::function]
async fn find_nearest_package_manifest(
    dir: FileSystemPath,
) -> Result<Vc<OptionPackageManifestInfo>> {
    let pkg_path = dir.join("package.json")?;
    if let FileContent::Content(file) = &*pkg_path.read().await?
        && let Ok(text) = file.content().to_str()
        && let Ok(parsed) = serde_json::from_str::<RawPackageJson>(&text)
        && let (Some(name), Some(version)) = (parsed.name, parsed.version)
    {
        return Ok(Vc::cell(Some(PackageManifestInfo {
            name: name.into(),
            version: version.into(),
            dir,
            exports_json: parsed
                .exports
                .and_then(|v| serde_json::to_string(&v).ok())
                .map(Into::into),
            main: parsed.main.map(Into::into),
            module: parsed.module.map(Into::into),
        })));
    }

    if dir.is_root() {
        return Ok(Vc::cell(None));
    }
    Ok(find_nearest_package_manifest(dir.parent()))
}

#[turbo_tasks::value(transparent)]
pub struct OptionModuleSpecifier(Option<RcStr>);

/// Resolves the canonical versioned module specifier for a file inside `node_modules` or a
/// workspace package dependency, matching `@workflow/builders`'s `resolveModuleSpecifier()`.
///
/// Returns `None` for local application files and non-exported deep package files.
#[turbo_tasks::function]
pub async fn resolve_workflow_module_specifier(
    file_path: FileSystemPath,
    project_path: FileSystemPath,
) -> Result<Vc<OptionModuleSpecifier>> {
    let path_str = file_path.path.as_str();
    let in_node_modules =
        path_str.starts_with("node_modules/") || path_str.contains("/node_modules/");

    let pkg = find_nearest_package_manifest(file_path.parent()).await?;
    let Some(pkg) = pkg.as_ref() else {
        return Ok(Vc::cell(None));
    };

    if !in_node_modules {
        // Local project files (same package as project root) always use relative paths.
        if pkg.dir == project_path {
            return Ok(Vc::cell(None));
        }
        // Only treat an external directory with a package.json as a workspace package
        // if it is listed in the project's dependencies.
        let deps = project_dependency_names(project_path).await?;
        if !deps.iter().any(|d| d == &pkg.name) {
            return Ok(Vc::cell(None));
        }
    }

    let Some(relative_to_pkg) = pkg.dir.get_path_to(&file_path) else {
        return Ok(Vc::cell(None));
    };

    let exports_val: Option<serde_json::Value> = pkg
        .exports_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());

    if let Some(exports) = exports_val.as_ref()
        && let Some(subpath) = resolve_export_subpath(relative_to_pkg, exports)
        && !subpath.is_empty()
    {
        return Ok(Vc::cell(Some(
            format!("{}{}@{}", pkg.name, subpath, pkg.version).into(),
        )));
    }

    if is_root_entrypoint_file(relative_to_pkg, exports_val.as_ref(), pkg) {
        return Ok(Vc::cell(Some(
            format!("{}@{}", pkg.name, pkg.version).into(),
        )));
    }

    Ok(Vc::cell(None))
}

fn get_source_fallback_export_targets(relative_path: &str) -> Vec<String> {
    let mut fallbacks = HashSet::new();
    let ext_targets: &[(&str, &str)] = &[
        (".tsx", ".js"),
        (".ts", ".js"),
        (".mts", ".mjs"),
        (".cts", ".cjs"),
        (".jsx", ".js"),
    ];
    for (src_ext, dst_ext) in ext_targets {
        if let Some(stem) = relative_path.strip_suffix(src_ext) {
            fallbacks.insert(format!("{stem}{dst_ext}"));
            if let Some(src_stem) = stem.strip_prefix("src/") {
                fallbacks.insert(format!("dist/{src_stem}{dst_ext}"));
            }
            break;
        }
    }
    fallbacks.into_iter().collect()
}

fn normalize_export_path(path: &str) -> String {
    if path.starts_with("./") {
        path.to_string()
    } else {
        format!("./{path}")
    }
}

fn normalize_package_target_path(path: &str) -> &str {
    path.strip_prefix("./")
        .or_else(|| path.strip_prefix('/'))
        .unwrap_or(path)
}

fn export_target_matches(target: &serde_json::Value, comparable: &HashSet<String>) -> bool {
    match target {
        serde_json::Value::String(s) => comparable.contains(&normalize_export_path(s)),
        serde_json::Value::Array(arr) => arr
            .iter()
            .any(|item| export_target_matches(item, comparable)),
        serde_json::Value::Object(map) => {
            const CONDITIONS: &[&str] = &["workflow", "default", "require", "import", "node"];
            CONDITIONS.iter().any(|condition| {
                map.get(*condition)
                    .is_some_and(|val| export_target_matches(val, comparable))
            })
        }
        _ => false,
    }
}

fn resolve_export_subpath(relative_path: &str, exports: &serde_json::Value) -> Option<String> {
    let map = exports.as_object()?;
    let mut comparable_targets = HashSet::new();
    comparable_targets.insert(format!("./{relative_path}"));
    for fallback in get_source_fallback_export_targets(relative_path) {
        comparable_targets.insert(format!("./{fallback}"));
    }

    for (subpath, target) in map {
        if !subpath.starts_with('.') {
            continue;
        }
        if export_target_matches(target, &comparable_targets) {
            return Some(if subpath == "." {
                String::new()
            } else {
                subpath[1..].to_string()
            });
        }
    }
    None
}

fn has_root_export(exports: &serde_json::Value) -> bool {
    match exports {
        serde_json::Value::String(_) | serde_json::Value::Array(_) => true,
        serde_json::Value::Object(map) => {
            if !map.is_empty() && map.keys().all(|k| !k.starts_with('.')) {
                return true;
            }
            map.contains_key(".")
        }
        _ => false,
    }
}

fn is_root_entrypoint_file(
    relative_file_path: &str,
    exports: Option<&serde_json::Value>,
    pkg: &PackageManifestInfo,
) -> bool {
    if let Some(exports) = exports {
        let root_target = if let Some(map) = exports.as_object()
            && let Some(dot) = map.get(".")
        {
            dot
        } else if has_root_export(exports) {
            exports
        } else {
            return false;
        };

        let mut comparable = HashSet::new();
        comparable.insert(format!("./{relative_file_path}"));
        for fallback in get_source_fallback_export_targets(relative_file_path) {
            comparable.insert(format!("./{fallback}"));
        }
        return export_target_matches(root_target, &comparable);
    }

    let mut candidates: Vec<&str> = Vec::new();
    if let Some(m) = pkg.module.as_deref() {
        candidates.push(normalize_package_target_path(m));
    }
    if let Some(m) = pkg.main.as_deref() {
        candidates.push(normalize_package_target_path(m));
    }
    candidates.extend([
        "index.js",
        "index.mjs",
        "index.cjs",
        "index.ts",
        "index.mts",
        "index.cts",
    ]);

    candidates.contains(&relative_file_path)
}
