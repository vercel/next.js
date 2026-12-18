use std::collections::{BTreeMap, BTreeSet};

use swc_core::{common::DUMMY_SP, ecma::ast::*};

use super::naming;

/// Fast byte-level pre-check before running [`super::StepTransform`].
///
/// Mirrors `@workflow/builders`'s `turbopackContentPattern` / `detectWorkflowPatterns`
/// so non-workflow modules skip AST traversal completely.
pub fn may_contain_workflow_syntax(source: &str) -> bool {
    source.contains("use workflow")
        || source.contains("use step")
        || source.contains("WORKFLOW_SERIALIZE")
        || source.contains("WORKFLOW_DESERIALIZE")
        || source.contains("workflow-serialize")
        || source.contains("workflow-deserialize")
}

/// Structured representation of the `/**__internal_workflows{...}*/` metadata
/// emitted by [`super::StepTransform`].
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WorkflowModuleManifest {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub workflows: BTreeMap<String, BTreeMap<String, WorkflowManifestEntry>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub steps: BTreeMap<String, BTreeMap<String, StepManifestEntry>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub classes: BTreeMap<String, BTreeMap<String, ClassManifestEntry>>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowManifestEntry {
    pub workflow_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepManifestEntry {
    pub step_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassManifestEntry {
    pub class_id: String,
}

impl WorkflowModuleManifest {
    pub fn has_workflows(&self) -> bool {
        !self.workflows.is_empty()
    }

    pub fn has_steps(&self) -> bool {
        !self.steps.is_empty()
    }

    pub fn has_classes(&self) -> bool {
        !self.classes.is_empty()
    }

    pub fn is_empty(&self) -> bool {
        self.workflows.is_empty() && self.steps.is_empty() && self.classes.is_empty()
    }

    pub fn merge(&mut self, other: WorkflowModuleManifest) {
        for (file, entries) in other.workflows {
            self.workflows.entry(file).or_default().extend(entries);
        }
        for (file, entries) in other.steps {
            self.steps.entry(file).or_default().extend(entries);
        }
        for (file, entries) in other.classes {
            self.classes.entry(file).or_default().extend(entries);
        }
    }
}

const INTERNAL_WORKFLOWS_PREFIX: &str = "/**__internal_workflows";
const INTERNAL_WORKFLOWS_SUFFIX: &str = "*/";

/// Extracts the [`WorkflowModuleManifest`] emitted by [`super::StepTransform`] directly from a
/// transformed SWC [`Program`], without re-parsing source text.
pub fn parse_workflow_manifest(program: &Program) -> Option<WorkflowModuleManifest> {
    let extract_from_stmt = |stmt: &Stmt| -> Option<WorkflowModuleManifest> {
        let Stmt::Expr(ExprStmt { expr, .. }) = stmt else {
            return None;
        };
        let Expr::Lit(Lit::Str(str_lit)) = &**expr else {
            return None;
        };
        let text = str_lit.value.to_string_lossy();
        let json = text
            .strip_prefix(INTERNAL_WORKFLOWS_PREFIX)?
            .strip_suffix(INTERNAL_WORKFLOWS_SUFFIX)?;
        serde_json::from_str(json).ok()
    };

    match program {
        Program::Module(module) => module.body.iter().find_map(|item| match item {
            ModuleItem::Stmt(stmt) => extract_from_stmt(stmt),
            _ => None,
        }),
        Program::Script(script) => script.body.iter().find_map(extract_from_stmt),
    }
}

/// Formats the `/**__internal_workflows{...}*/` comment string and wraps it in a `ModuleItem`.
pub fn format_metadata_comment(
    filename: &str,
    module_path: &str,
    workflows: BTreeMap<String, String>,
    steps: BTreeMap<String, String>,
    classes: BTreeSet<String>,
) -> Option<ModuleItem> {
    let relative_filename = filename.replace('\\', "/");
    let mut parts = Vec::new();

    if !workflows.is_empty() {
        let entries: Vec<String> = workflows
            .into_iter()
            .map(|(k, id)| format!("\"{k}\":{{\"workflowId\":\"{id}\"}}"))
            .collect();
        parts.push(format!(
            "\"workflows\":{{\"{relative_filename}\":{{{}}}}}",
            entries.join(",")
        ));
    }
    if !steps.is_empty() {
        let entries: Vec<String> = steps
            .into_iter()
            .map(|(k, id)| format!("\"{k}\":{{\"stepId\":\"{id}\"}}"))
            .collect();
        parts.push(format!(
            "\"steps\":{{\"{relative_filename}\":{{{}}}}}",
            entries.join(",")
        ));
    }
    if !classes.is_empty() {
        let entries: Vec<String> = classes
            .into_iter()
            .map(|cls| {
                let id = naming::format_name("class", module_path, &cls);
                format!("\"{cls}\":{{\"classId\":\"{id}\"}}")
            })
            .collect();
        parts.push(format!(
            "\"classes\":{{\"{relative_filename}\":{{{}}}}}",
            entries.join(",")
        ));
    }

    if parts.is_empty() {
        return None;
    }

    let comment = format!(
        "{INTERNAL_WORKFLOWS_PREFIX}{{{}}}{INTERNAL_WORKFLOWS_SUFFIX}",
        parts.join(",")
    );
    Some(ModuleItem::Stmt(Stmt::Expr(ExprStmt {
        span: DUMMY_SP,
        expr: Box::new(Expr::Lit(Lit::Str(Str {
            span: DUMMY_SP,
            value: comment.clone().into(),
            raw: Some(comment.into()),
        }))),
    })))
}
