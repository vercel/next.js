use anyhow::Result;
use async_trait::async_trait;
use rustc_hash::FxHashSet;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};

use crate::{
    asset::{Asset, AssetContent},
    chunk::ChunkingContext,
    ident::AssetIdent,
    issue::{Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    output::{OutputAsset, OutputAssets, OutputAssetsReference},
    source::Source,
};

/// A file written as a side effect of transforming a source, such as a webpack loader's
/// `this.emitFile()`.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub struct EmittedFile {
    /// Relative to the [`EmittedFilesLocation`] of the chunking context that chunks the module.
    pub name: RcStr,
    /// The resource whose transform emitted the file, for diagnostics.
    pub origin: FileSystemPath,
    pub content: ResolvedVc<FileContent>,
}

/// Sorted by name, with one file per name.
#[turbo_tasks::value(transparent)]
pub struct EmittedFiles(Vec<ResolvedVc<EmittedFile>>);

/// Implemented by [`Source`]s that emit files. Modules created from such a source reference the
/// files as output assets, so they are emitted alongside the chunks that contain the module.
#[turbo_tasks::value_trait]
pub trait SourceEmittedFiles {
    /// Includes the files of the source this one was transformed from.
    #[turbo_tasks::function]
    fn emitted_files(self: Vc<Self>) -> Vc<EmittedFiles>;
}

#[turbo_tasks::function]
pub async fn source_emitted_files(source: ResolvedVc<Box<dyn Source>>) -> Result<Vc<EmittedFiles>> {
    Ok(
        match ResolvedVc::try_sidecast::<Box<dyn SourceEmittedFiles>>(source) {
            Some(source) => source.emitted_files(),
            None => Vc::cell(Vec::new()),
        },
    )
}

/// Merges the files of the source a transform started from with the files the transform emitted
/// itself. The transform's files win, like later webpack loaders overwriting compilation assets.
pub async fn with_inner_emitted_files(
    inner: ResolvedVc<Box<dyn Source>>,
    files: Vec<ResolvedVc<EmittedFile>>,
) -> Result<Vc<EmittedFiles>> {
    let inner = source_emitted_files(*inner).await?;
    if inner.is_empty() && files.is_empty() {
        return Ok(Vc::cell(Vec::new()));
    }
    let mut by_name = std::collections::BTreeMap::new();
    for file in inner.iter().chain(files.iter()) {
        by_name.insert(file.await?.name.clone(), *file);
    }
    Ok(Vc::cell(by_name.into_values().collect()))
}

/// Where a chunking context writes emitted files, like webpack's `output.path`.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub struct EmittedFilesLocation {
    /// File names are relative to this directory.
    pub root: FileSystemPath,
    /// Files outside of this directory are rejected.
    pub boundary: FileSystemPath,
    /// Files inside the first directory are written to the same relative path in the second, e.g.
    /// to let a server compiler emit public files into the client output.
    pub rebase: Option<(FileSystemPath, FileSystemPath)>,
}

impl EmittedFilesLocation {
    pub fn in_output_root(output_root: FileSystemPath) -> ResolvedVc<Self> {
        EmittedFilesLocation {
            root: output_root.clone(),
            boundary: output_root,
            rebase: None,
        }
        .resolved_cell()
    }
}

/// `None` leaves emitted files unplaced, for an embedder that reads them from the output assets
/// itself, like webpack's `importModule()` passing a child compilation's assets to its parent.
#[turbo_tasks::value(transparent)]
pub struct OptionEmittedFilesLocation(Option<ResolvedVc<EmittedFilesLocation>>);

/// The output assets for the files a module's source emitted, placed for `chunking_context`.
#[turbo_tasks::function]
pub async fn emitted_files_output_assets(
    source: ResolvedVc<Box<dyn Source>>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<Vc<OutputAssets>> {
    let files = source_emitted_files(*source).await?;
    if files.is_empty() {
        return Ok(OutputAssets::empty());
    }
    let Some(location) = *chunking_context.emitted_files_location().await? else {
        let output_root = chunking_context.output_root().owned().await?;
        return files
            .iter()
            .map(async |file| {
                Ok(ResolvedVc::upcast::<Box<dyn OutputAsset>>(
                    EmittedOutputAsset::new(output_root.clone(), **file)
                        .to_resolved()
                        .await?,
                ))
            })
            .try_join()
            .await
            .map(Vc::cell);
    };
    let location = location.await?;
    let files = files
        .iter()
        .map(async |file| Ok((*file, file.await?)))
        .try_join()
        .await?;
    let mut placed = Vec::new();
    for (vc, file) in &files {
        let name = file.name.split('?').next().unwrap_or_default();
        #[cfg(target_os = "windows")]
        let name = name.replace('\\', "/");
        let relative = name.trim_start_matches('/');
        if relative.is_empty()
            || relative.ends_with('/')
            || matches!(relative.rsplit('/').next(), Some("." | ".."))
        {
            emitted_file_issue(file, "names a directory rather than a file");
            continue;
        }
        let Some(path) = location
            .root
            .join(relative)
            .ok()
            .filter(|path| path.is_inside_ref(&location.boundary))
        else {
            emitted_file_issue(file, "is outside of the output directory");
            continue;
        };
        let path = if let Some((from, to)) = &location.rebase
            && let Some(relative) = from.get_path_to(&path)
        {
            to.join(relative)?
        } else {
            path
        };
        placed.push((path, file, *vc));
    }
    let paths = placed
        .iter()
        .map(|(path, ..)| path.clone())
        .collect::<FxHashSet<_>>();
    placed
        .into_iter()
        .filter(|(path, file, _)| {
            let is_directory = paths
                .iter()
                .any(|other| other != path && other.is_inside_ref(path));
            if is_directory {
                emitted_file_issue(file, "is also the directory of another emitted file");
            }
            !is_directory
        })
        .map(async |(path, _, file)| {
            Ok(ResolvedVc::upcast::<Box<dyn OutputAsset>>(
                EmittedOutputAsset::new(path, *file).to_resolved().await?,
            ))
        })
        .try_join()
        .await
        .map(Vc::cell)
}

/// Carries the emitted files of a transform's input when the transform creates an unrelated
/// source, such as a JSON module created from a loader's output.
#[turbo_tasks::value]
pub struct EmittedFilesForwardingSource {
    source: ResolvedVc<Box<dyn Source>>,
    emitted_from: ResolvedVc<Box<dyn Source>>,
}

#[turbo_tasks::value_impl]
impl EmittedFilesForwardingSource {
    /// Returns `source` unchanged unless `emitted_from` emits files that it would drop.
    #[turbo_tasks::function]
    pub fn new(
        source: ResolvedVc<Box<dyn Source>>,
        emitted_from: ResolvedVc<Box<dyn Source>>,
    ) -> Vc<Box<dyn Source>> {
        if source == emitted_from
            || ResolvedVc::try_sidecast::<Box<dyn SourceEmittedFiles>>(emitted_from).is_none()
            || ResolvedVc::try_sidecast::<Box<dyn SourceEmittedFiles>>(source).is_some()
        {
            return *source;
        }
        Vc::upcast(
            EmittedFilesForwardingSource {
                source,
                emitted_from,
            }
            .cell(),
        )
    }
}

#[turbo_tasks::value_impl]
impl Source for EmittedFilesForwardingSource {
    #[turbo_tasks::function]
    fn ident(&self) -> Vc<AssetIdent> {
        self.source.ident()
    }

    #[turbo_tasks::function]
    fn description(&self) -> Vc<RcStr> {
        self.source.description()
    }
}

#[turbo_tasks::value_impl]
impl Asset for EmittedFilesForwardingSource {
    #[turbo_tasks::function]
    fn content(&self) -> Vc<AssetContent> {
        self.source.content()
    }
}

#[turbo_tasks::value_impl]
impl SourceEmittedFiles for EmittedFilesForwardingSource {
    #[turbo_tasks::function]
    fn emitted_files(&self) -> Vc<EmittedFiles> {
        source_emitted_files(*self.emitted_from)
    }
}

#[turbo_tasks::value]
pub struct EmittedOutputAsset {
    path: FileSystemPath,
    pub file: ResolvedVc<EmittedFile>,
}

#[turbo_tasks::value_impl]
impl EmittedOutputAsset {
    #[turbo_tasks::function]
    pub fn new(path: FileSystemPath, file: ResolvedVc<EmittedFile>) -> Vc<Self> {
        Self { path, file }.cell()
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for EmittedOutputAsset {
    #[turbo_tasks::function]
    fn path(&self) -> Vc<FileSystemPath> {
        self.path.clone().cell()
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for EmittedOutputAsset {}

#[turbo_tasks::value_impl]
impl Asset for EmittedOutputAsset {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        Ok(AssetContent::file(*self.file.await?.content))
    }
}

fn emitted_file_issue(file: &EmittedFile, problem: &str) {
    EmittedFileIssue {
        path: file.origin.clone(),
        description: format!(
            "The file {:?} emitted by a webpack loader or PostCSS plugin {problem}.",
            file.name
        )
        .into(),
    }
    .resolved_cell()
    .emit();
}

#[turbo_tasks::value(shared)]
struct EmittedFileIssue {
    path: FileSystemPath,
    description: RcStr,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for EmittedFileIssue {
    fn stage(&self) -> IssueStage {
        IssueStage::Emit
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.path.clone())
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!("Invalid emitted file")))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(self.description.clone())))
    }
}
