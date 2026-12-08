use anyhow::Result;
use async_trait::async_trait;
use rustc_hash::FxHashSet;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{FxIndexMap, ResolvedVc, TryJoinIterExt, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};

use crate::{
    asset::{Asset, AssetContent},
    ident::AssetIdent,
    issue::{Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    output::{OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsWithReferenced},
    source::Source,
};

/// A file written as a side effect of transforming a source, such as a webpack loader's
/// `this.emitFile()`.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub struct EmittedFile {
    /// Relative to the [`EmittedFilesLocation`] of the transform that emitted it.
    pub name: RcStr,
    /// The resource whose transform emitted the file, for diagnostics.
    pub origin: FileSystemPath,
    pub content: ResolvedVc<FileContent>,
}

/// Where a transform writes the files it emits, like webpack's `output.path`.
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

/// References `source` as an [`OutputAssetsReference`] if it implements the trait, letting
/// `expand_output_assets` expand its emitted files lazily without eagerly evaluating them here.
#[turbo_tasks::function]
pub fn source_output_assets(source: ResolvedVc<Box<dyn Source>>) -> Vc<OutputAssetsWithReferenced> {
    let Some(reference) = ResolvedVc::try_sidecast::<Box<dyn OutputAssetsReference>>(source) else {
        return OutputAssetsWithReferenced::empty();
    };
    OutputAssetsWithReferenced {
        assets: OutputAssets::empty_resolved(),
        referenced_assets: OutputAssets::empty_resolved(),
        references: ResolvedVc::cell(vec![reference]),
    }
    .cell()
}

/// The output assets for files emitted by a transform of `inner`, together with the ones `inner`
/// references. The transform's files win on the same path, like later webpack loaders overwriting
/// compilation assets.
pub async fn emitted_files_output_assets(
    inner: ResolvedVc<Box<dyn Source>>,
    files: &[ResolvedVc<EmittedFile>],
    location: Option<ResolvedVc<EmittedFilesLocation>>,
) -> Result<Vc<OutputAssetsWithReferenced>> {
    let inner = source_output_assets(*inner);
    let (Some(location), false) = (location, files.is_empty()) else {
        return Ok(inner);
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
    let own = placed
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
            Ok((
                path.clone(),
                ResolvedVc::upcast::<Box<dyn OutputAsset>>(
                    EmittedOutputAsset::new(path, *file).to_resolved().await?,
                ),
            ))
        })
        .try_join()
        .await?;
    let mut by_path = FxIndexMap::default();
    for asset in inner.all_assets().await?.iter() {
        by_path.insert(asset.path().owned().await?, *asset);
    }
    by_path.extend(own);
    Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(
        by_path.into_values().collect(),
    )))
}

/// Preserves the [`OutputAssetsReference`] of a transform's input when a downstream
/// `SourceTransform` (such as `JsonSourceTransform`, `TextSourceTransform`, `BytesSourceTransform`,
/// `ContentTypeSourceTransform`, or `MdxTransform`) replaces the source with a new `VirtualSource`
/// or wrapper that does not implement [`OutputAssetsReference`].
#[turbo_tasks::value]
pub struct EmittedFilesForwardingSource {
    pub source: ResolvedVc<Box<dyn Source>>,
    emitted_from: ResolvedVc<Box<dyn Source>>,
}

#[turbo_tasks::value_impl]
impl EmittedFilesForwardingSource {
    /// Returns `source` unchanged unless `emitted_from` references output assets that it would
    /// drop.
    #[turbo_tasks::function]
    pub fn new(
        source: ResolvedVc<Box<dyn Source>>,
        emitted_from: ResolvedVc<Box<dyn Source>>,
    ) -> Vc<Box<dyn Source>> {
        if source == emitted_from
            || ResolvedVc::try_sidecast::<Box<dyn OutputAssetsReference>>(emitted_from).is_none()
            || ResolvedVc::try_sidecast::<Box<dyn OutputAssetsReference>>(source).is_some()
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
impl OutputAssetsReference for EmittedFilesForwardingSource {
    #[turbo_tasks::function]
    fn references(&self) -> Vc<OutputAssetsWithReferenced> {
        source_output_assets(*self.emitted_from)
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
