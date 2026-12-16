use anyhow::Result;
use async_trait::async_trait;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{FxIndexMap, ResolvedVc, TryFlatJoinIterExt, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};

use crate::{
    asset::{Asset, AssetContent},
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
    let own = files
        .iter()
        .copied()
        .map(async |vc| {
            let file = vc.await?;
            let relative = file.name.as_str();
            if relative.is_empty()
                || relative.ends_with('/')
                || matches!(relative.rsplit('/').next(), Some("." | ".."))
            {
                emitted_file_issue(
                    file.origin.clone(),
                    file.name.clone(),
                    rcstr!("names a directory rather than a file"),
                )
                .await?;
                return Ok(None);
            }
            let Some(path) = location
                .root
                .join(relative)
                .ok()
                .filter(|path| path.is_inside_ref(&location.boundary))
            else {
                emitted_file_issue(
                    file.origin.clone(),
                    file.name.clone(),
                    rcstr!("is outside of the output directory"),
                )
                .await?;
                return Ok(None);
            };
            let path = if let Some((from, to)) = &location.rebase
                && let Some(relative) = from.get_path_to(&path)
            {
                to.join(relative)?
            } else {
                path
            };
            Ok(Some((
                path.clone(),
                ResolvedVc::upcast::<Box<dyn OutputAsset>>(
                    EmittedOutputAsset::new(path, *vc).to_resolved().await?,
                ),
            )))
        })
        .try_flat_join()
        .await?;
    let own_by_path: FxIndexMap<_, _> = own.into_iter().collect();
    let mut assets = Vec::new();
    for asset in inner.all_assets().await?.iter() {
        if !own_by_path.contains_key(&*asset.path().await?) {
            assets.push(*asset);
        }
    }
    assets.extend(own_by_path.into_values());
    Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(assets)))
}

#[turbo_tasks::value]
pub struct EmittedOutputAsset {
    path: FileSystemPath,
    file: ResolvedVc<EmittedFile>,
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

#[turbo_tasks::function]
fn emitted_file_issue(origin: FileSystemPath, name: RcStr, problem: RcStr) {
    EmittedFileIssue {
        path: origin,
        description: format!(
            "The file {:?} emitted by a webpack loader or PostCSS plugin {problem}.",
            name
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
