//! `.go` imports on the native RSC runtime. Importing any `.go` file imports its whole package,
//! the file's directory. Every exported function of the package is importable, so an export
//! that can't be called with JSON arguments and results is a build error, not a skip.
//!
//! The build only scans the package so far: it doesn't compile it, so an import of a clean
//! package is a build error too.
use anyhow::{Context, Result};
use async_trait::async_trait;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ReadRef, ResolvedVc, Vc};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack::{ModuleAssetContext, module_options::CustomModuleType};
use turbopack_core::{
    asset::AssetContent,
    context::AssetContext,
    file_source::FileSource,
    issue::{Issue, IssueExt, IssueSeverity, IssueSource, IssueStage, StyledString},
    module::Module,
    reference_type::ReferenceType,
    source::Source,
    source_pos::SourcePos,
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::EcmascriptInputTransforms;
use turbopack_go::{GoExports, GoSourceSelection, go_exports, go_source_set};

use crate::{app::go_session, project::Project};

/// The module type of a `.go` file in the native RSC runtime's layer.
#[turbo_tasks::value]
pub struct GoImportModuleType {
    project: ResolvedVc<Project>,
}

#[turbo_tasks::value_impl]
impl GoImportModuleType {
    #[turbo_tasks::function]
    pub fn new(project: ResolvedVc<Project>) -> Vc<Self> {
        GoImportModuleType { project }.cell()
    }
}

#[turbo_tasks::value_impl]
impl CustomModuleType for GoImportModuleType {
    #[turbo_tasks::function]
    fn create_module(
        &self,
        source: Vc<Box<dyn Source>>,
        module_asset_context: Vc<ModuleAssetContext>,
        _reference_type: ReferenceType,
    ) -> Vc<Box<dyn Module>> {
        go_import_module(*self.project, source, module_asset_context)
    }

    #[turbo_tasks::function]
    fn extend_ecmascript_transforms(
        self: Vc<Self>,
        _preprocess: Vc<EcmascriptInputTransforms>,
        _main: Vc<EcmascriptInputTransforms>,
        _postprocess: Vc<EcmascriptInputTransforms>,
    ) -> Result<Vc<Box<dyn CustomModuleType>>> {
        anyhow::bail!("Go imports don't support Ecmascript transforms");
    }
}

/// Every `.go` file of a package resolves to the package's one module.
#[turbo_tasks::function]
async fn go_import_module(
    project: ResolvedVc<Project>,
    source: ResolvedVc<Box<dyn Source>>,
    module_asset_context: ResolvedVc<ModuleAssetContext>,
) -> Result<Vc<Box<dyn Module>>> {
    let directory = source.ident().await?.path.parent();
    Ok(go_package_module(
        *project,
        directory,
        *module_asset_context,
    ))
}

/// Scans the package in `directory` and reports its problems. The build doesn't compile Go
/// packages yet, so a clean package is reported as not implemented, with its exports.
#[turbo_tasks::function]
async fn go_package_module(
    project: ResolvedVc<Project>,
    directory: FileSystemPath,
    module_asset_context: ResolvedVc<ModuleAssetContext>,
) -> Result<Vc<Box<dyn Module>>> {
    let (exports, root) = go_package(project, directory.clone()).await?;
    if exports.problems.is_empty() {
        // Where the error points: the file of the package's first function.
        let file = root.join(
            &exports
                .functions
                .first()
                .context("a Go package without functions has no problems")?
                .position
                .file,
        )?;
        let names = exports
            .functions
            .iter()
            .map(|function| format!("`{}`", function.name))
            .collect::<Vec<_>>()
            .join(", ");
        GoImportIssue {
            path: file,
            source: None,
            title: rcstr!("Go imports aren't implemented yet"),
            description: format!(
                "The Go package `{}` exports {names}. Pages on the native RSC runtime will be \
                 able to call them, but the build doesn't compile Go packages yet.",
                exports.package
            )
            .into(),
        }
        .resolved_cell()
        .emit();
        return placeholder_module(directory, module_asset_context).await;
    }
    for problem in &exports.problems {
        let file = root.join(&problem.position.file)?;
        let title = if let Some(function) = &problem.function {
            format!("The Go function `{function}` can't be imported")
        } else if exports.package.is_empty() {
            format!("The Go package in {} can't be imported", directory.path)
        } else {
            format!("The Go package `{}` can't be imported", exports.package)
        };
        let mut description = capitalize(&problem.message);
        if problem.function.is_some() {
            description.push_str(
                ". Arguments and results are passed as JSON. Parameters can be booleans, \
                 integers, floats, strings, and slices, arrays, string-keyed maps, structs, and \
                 pointers made of those, including types declared in the package. A function can \
                 return nothing, one such value, an error, or a value and an error. A function \
                 whose first parameter is a context.Context is async.",
            );
        }
        GoImportIssue {
            path: file.clone(),
            source: Some(IssueSource::from_single_line_col(
                ResolvedVc::upcast(FileSource::new(file).to_resolved().await?),
                SourcePos {
                    line: problem.position.line.saturating_sub(1),
                    column: problem.position.column.saturating_sub(1),
                },
            )),
            title: title.into(),
            description: description.into(),
        }
        .resolved_cell()
        .emit();
    }
    placeholder_module(directory, module_asset_context).await
}

/// The module of a package, for now. The build fails with the package's issues, so the module
/// only has to exist.
async fn placeholder_module(
    directory: FileSystemPath,
    module_asset_context: ResolvedVc<ModuleAssetContext>,
) -> Result<Vc<Box<dyn Module>>> {
    // Not ESM, so the importer's named imports aren't checked against it.
    let code = "throw new Error(\"Go imports aren't implemented yet\")\n";
    let placeholder = VirtualSource::new(
        directory.join("[go package].js")?,
        AssetContent::file(FileContent::Content(File::from(code)).cell()),
    );
    Ok(module_asset_context
        .process(
            Vc::upcast(placeholder),
            ReferenceType::Internal(ResolvedVc::cell(Default::default())),
        )
        .module())
}

/// Scans the package in `directory`, through the project's Go sessions. Returns its
/// exports and the root that the scan's file names are relative to.
async fn go_package(
    project: ResolvedVc<Project>,
    directory: FileSystemPath,
) -> Result<(ReadRef<GoExports>, FileSystemPath)> {
    let source_root = project.project_root_path().owned().await?;
    let session = go_session(project).await?.to_resolved().await?;
    let sources = go_source_set(
        source_root,
        directory,
        GoSourceSelection::Directory,
        *session,
    )
    .to_resolved()
    .await?;
    let root = sources.await?.root.clone();
    let exports = go_exports(*sources, *session).await?;
    Ok((exports, root))
}

fn capitalize(message: &str) -> String {
    let mut chars = message.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

#[turbo_tasks::value]
struct GoImportIssue {
    path: FileSystemPath,
    source: Option<IssueSource>,
    title: RcStr,
    description: RcStr,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for GoImportIssue {
    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }
    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.path.clone())
    }
    fn source(&self) -> Option<IssueSource> {
        self.source
    }
    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(self.title.clone()))
    }
    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(self.description.clone())))
    }
}
