use anyhow::{Ok, Result};
use async_trait::async_trait;
use smallvec::{SmallVec, smallvec};
use tracing::Instrument;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    FxIndexMap, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt, ValueToStringRef, Vc,
};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbo_tasks_hash::{encode_hex, hash_xxh3_hash64};
use turbopack_core::{
    asset::{Asset, AssetContent},
    emitted_output::EmittedOutputAsset,
    issue::{Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    output::{ExpandedOutputAssets, OutputAsset, OutputAssets},
    reference::all_assets_from_entries,
    source_map::SourceMapAsset,
};

/// Emits all assets transitively reachable from the given chunks, that are
/// inside the node root or the client root.
///
/// Assets inside the given client root are rebased to the given client output
/// path.
#[turbo_tasks::function]
pub async fn emit_all_assets(
    assets: Vc<OutputAssets>,
    node_root: FileSystemPath,
    client_relative_path: FileSystemPath,
    client_output_path: FileSystemPath,
) -> Result<()> {
    emit_assets(
        all_assets_from_entries(assets),
        node_root,
        client_relative_path,
        client_output_path,
    )
    .as_side_effect()
    .await?;
    Ok(())
}

/// Emits all assets transitively reachable from the given chunks, that are
/// inside the node root or the client root.
///
/// Assets inside the given client root are rebased to the given client output
/// path.
#[turbo_tasks::function]
pub async fn emit_assets(
    assets: Vc<ExpandedOutputAssets>,
    node_root: FileSystemPath,
    client_relative_path: FileSystemPath,
    client_output_path: FileSystemPath,
) -> Result<()> {
    let assets = assets
        .await?
        .iter()
        .copied()
        .map(async |asset| {
            let path = asset.path().owned().await?;
            let output_path = if path.is_inside_ref(&node_root) {
                path
            } else if path.is_inside_ref(&client_relative_path)
                && let Some(relative) = client_relative_path.get_path_to(&path)
            {
                // Client assets are prefixed with `_next`. Rebase them onto `client_output_path`
                // so client and node assets share one conflict-checked output namespace.
                client_output_path.join(relative)?
            } else {
                return Ok(None);
            };
            Ok(Some((output_path, asset)))
        })
        .try_flat_join()
        .await?;

    type AssetVec = SmallVec<[ResolvedVc<Box<dyn OutputAsset>>; 1]>;
    let mut assets_by_path: FxIndexMap<FileSystemPath, AssetVec> = FxIndexMap::default();
    for (output_path, asset) in assets {
        assets_by_path
            .entry(output_path)
            .or_insert_with(|| smallvec![])
            .push(asset);
    }

    assets_by_path
        .into_iter()
        .map(|(path, assets)| {
            let node_root = node_root.clone();

            async move {
                let mut asset = *assets.first().unwrap();
                // When identical emitted files share a path and only some carry a source map,
                // emit one with a map so its `sourceMappingURL` matches the emitted `.map` file.
                if assets.len() > 1
                    && let Some(emitted) =
                        ResolvedVc::try_downcast_type::<EmittedOutputAsset>(asset)
                    && !*emitted.has_source_map().await?
                {
                    for &candidate in &assets[1..] {
                        if let Some(candidate_emitted) =
                            ResolvedVc::try_downcast_type::<EmittedOutputAsset>(candidate)
                            && *candidate_emitted.has_source_map().await?
                        {
                            asset = candidate;
                            break;
                        }
                    }
                }
                let span = tracing::info_span!(
                    "emit asset",
                    name = %path.to_string_ref().await?
                );
                async move {
                    emit_to_path(*asset, path.clone()).as_side_effect().await?;
                    // This needs to be after `emit_to_path()`, so the asset is emitted even if
                    // this method crashes due to eventual consistency.
                    check_duplicates(&path, &assets, &node_root).await?;
                    Ok(())
                }
                .instrument(span)
                .await
            }
        })
        .try_join()
        .await?;
    Ok(())
}

/// Checks for duplicate assets at the same path. If duplicates with different
/// content are found, emits an `EmitConflictIssue` for the first conflict.
pub async fn check_duplicates(
    path: &FileSystemPath,
    assets: &[ResolvedVc<Box<dyn OutputAsset>>],
    node_root: &FileSystemPath,
) -> Result<()> {
    let Some((first, rest)) = assets.split_first() else {
        return Ok(());
    };
    let ext: RcStr = path.extension().unwrap_or_default().into();
    let conflicts = rest
        .iter()
        .map(|next| assets_diff(**next, **first, ext.clone(), node_root.clone()).owned())
        .try_flat_join()
        .await?;
    if let Some(detail) = conflicts.into_iter().next() {
        #[turbo_tasks::function]
        fn emit_conflict_issue(path: FileSystemPath, detail: RcStr) {
            EmitConflictIssue {
                asset_path: path.clone(),
                detail,
            }
            .resolved_cell()
            .emit();
        }
        emit_conflict_issue(path.clone(), detail)
            .as_side_effect()
            .await?;
    }
    Ok(())
}

#[turbo_tasks::function]
async fn emit_to_path(asset: Vc<Box<dyn OutputAsset>>, path: FileSystemPath) -> Result<()> {
    asset
        .content()
        .to_resolved()
        .await?
        .write(path)
        .as_side_effect()
        .await?;
    Ok(())
}

/// Compares two assets that target the same output path. If their content
/// differs, writes both versions under `node_root` as `<hash>.<ext>` and
/// returns a description of the difference.
#[turbo_tasks::function]
async fn assets_diff(
    asset1: ResolvedVc<Box<dyn OutputAsset>>,
    asset2: ResolvedVc<Box<dyn OutputAsset>>,
    extension: RcStr,
    node_root: FileSystemPath,
) -> Result<Vc<Option<RcStr>>> {
    if let (Some(emitted1), Some(emitted2)) = (
        ResolvedVc::try_downcast_type::<EmittedOutputAsset>(asset1),
        ResolvedVc::try_downcast_type::<EmittedOutputAsset>(asset2),
    ) {
        return Ok(Vc::cell(
            file_contents_diff(
                emitted1.emitted_content(),
                emitted2.emitted_content(),
                &extension,
                &node_root,
            )
            .await?
            .map(Into::into),
        ));
    }
    if let (Some(map1), Some(map2)) = (
        ResolvedVc::try_downcast_type::<SourceMapAsset>(asset1),
        ResolvedVc::try_downcast_type::<SourceMapAsset>(asset2),
    ) && ResolvedVc::try_downcast_type::<EmittedOutputAsset>(map1.await?.generate_source_map())
        .is_some()
        && ResolvedVc::try_downcast_type::<EmittedOutputAsset>(map2.await?.generate_source_map())
            .is_some()
    {
        // Identical emitted files with different source maps are not a conflict; first map wins.
        return Ok(Vc::cell(None));
    }

    let content1 = asset1.content().await?;
    let content2 = asset2.content().await?;

    let detail = match (&*content1, &*content2) {
        (AssetContent::File(content1), AssetContent::File(content2)) => {
            file_contents_diff(**content1, **content2, &extension, &node_root).await?
        }
        (AssetContent::Redirect(content1), AssetContent::Redirect(content2)) => {
            if content1.target == content2.target && content1.target_type == content2.target_type {
                None
            } else {
                Some(format!(
                    "assets at the same path are both redirects but disagree: {:?} ({:?}) vs {:?} \
                     ({:?})",
                    content1.target, content1.target_type, content2.target, content2.target_type,
                ))
            }
        }
        _ => Some(
            "assets at the same path have different content types (one is a file, the other is a \
             redirect)"
                .into(),
        ),
    };

    Ok(Vc::cell(detail.map(|d| d.into())))
}

async fn file_contents_diff(
    content1: Vc<FileContent>,
    content2: Vc<FileContent>,
    extension: &str,
    node_root: &FileSystemPath,
) -> Result<Option<String>> {
    let content1 = content1.await?;
    let content2 = content2.await?;

    Ok(match (&*content1, &*content2) {
        (FileContent::NotFound, FileContent::NotFound) => None,
        (FileContent::Content(file1), FileContent::Content(file2)) => {
            if file1 == file2 {
                None
            } else {
                // Write both versions under node_root as <hash>.<ext> so the
                // user can diff them.
                let hash1 = encode_hex(hash_xxh3_hash64(file1.content().content_hash()));
                let hash2 = encode_hex(hash_xxh3_hash64(file2.content().content_hash()));
                let name1 = if extension.is_empty() {
                    hash1
                } else {
                    format!("{hash1}.{extension}")
                };
                let name2 = if extension.is_empty() {
                    hash2
                } else {
                    format!("{hash2}.{extension}")
                };
                let path1 = node_root.join(&name1)?;
                let path2 = node_root.join(&name2)?;
                path1
                    .write(FileContent::Content(file1.clone()).cell())
                    .as_side_effect()
                    .await?;
                path2
                    .write(FileContent::Content(file2.clone()).cell())
                    .as_side_effect()
                    .await?;
                Some(format!(
                    "file content differs, written to:\n  {}\n  {}",
                    path1.to_string_ref().await?,
                    path2.to_string_ref().await?,
                ))
            }
        }
        _ => Some(
            "assets at the same path have mismatched file content types (one task wants to write \
             the file, another wants to delete it)"
                .into(),
        ),
    })
}

#[turbo_tasks::value]
struct EmitConflictIssue {
    asset_path: FileSystemPath,
    detail: RcStr,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for EmitConflictIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.asset_path.clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Emit
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(
            "Two or more assets with different content were emitted to the same output path".into(),
        ))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(self.detail.clone())))
    }
}
