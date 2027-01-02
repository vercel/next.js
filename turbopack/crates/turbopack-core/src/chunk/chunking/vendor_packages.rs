use std::sync::LazyLock;

use anyhow::{Result, bail};
use regex::Regex;
use turbo_tasks::{FxIndexMap, ResolvedVc, TryJoinIterExt, ValueToString};

use crate::chunk::{ChunkItem, ChunkType, ChunkingContext, chunking::ChunkItemOrBatchWithInfo};

/// Expands all batches and ensures that there are only terminal ChunkItems left.
pub async fn expand_batches(
    chunk_items: Vec<&ChunkItemOrBatchWithInfo>,
    ty: ResolvedVc<Box<dyn ChunkType>>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
) -> Result<Vec<ChunkItemOrBatchWithInfo>> {
    let mut expanded = Vec::new();
    for item in chunk_items {
        match item {
            ChunkItemOrBatchWithInfo::ChunkItem { .. } => {
                expanded.push(item.clone());
            }
            ChunkItemOrBatchWithInfo::Batch { batch, .. } => {
                expanded.extend(
                    batch
                        .await?
                        .chunk_items
                        .iter()
                        .map(async |item| {
                            let size = ty.chunk_item_size(
                                *chunking_context,
                                *item.chunk_item,
                                item.async_info.map(|i| *i),
                            );
                            let asset_ident = item.chunk_item.asset_ident().to_string();
                            Ok(ChunkItemOrBatchWithInfo::ChunkItem {
                                chunk_item: *item,
                                size: *size.await?,
                                asset_ident: asset_ident.owned().await?,
                            })
                        })
                        .try_join()
                        .await?,
                );
            }
        }
    }
    Ok(expanded)
}

/// Splits chunk items by path heuristics into app code and vendor code (`node_modules`), and
/// vendor code by package name when it is bigger than `max_chunk_size`. Parts smaller than
/// `min_chunk_size` are folded together into one remaining part. A size of `0` disables the
/// respective step. Chunks are not created here, and the caller limits the size of the
/// resulting chunks. Batches must be expanded before (see [expand_batches]).
pub fn split_vendor_packages(
    chunk_items: Vec<&ChunkItemOrBatchWithInfo>,
    min_chunk_size: usize,
    max_chunk_size: usize,
) -> Result<Vec<Vec<&ChunkItemOrBatchWithInfo>>> {
    let chunk_size = |chunk_items: &[&ChunkItemOrBatchWithInfo]| {
        let total_size = chunk_items.iter().map(|item| item.size()).sum::<usize>();
        if max_chunk_size != 0 && total_size > max_chunk_size {
            ChunkSize::Large
        } else if total_size < min_chunk_size {
            ChunkSize::Small
        } else {
            ChunkSize::Perfect
        }
    };
    let mut app_chunk_items = Vec::new();
    let mut vendors_chunk_items = Vec::new();
    for item in chunk_items {
        let ChunkItemOrBatchWithInfo::ChunkItem { asset_ident, .. } = &item else {
            bail!("Batch items are not supported");
        };
        if is_app_code(asset_ident) {
            app_chunk_items.push(item);
        } else {
            vendors_chunk_items.push(item);
        }
    }
    let mut parts = Vec::new();
    let mut remaining = Vec::new();
    if !app_chunk_items.is_empty() {
        match chunk_size(&app_chunk_items) {
            ChunkSize::Small => remaining.extend(app_chunk_items),
            ChunkSize::Perfect | ChunkSize::Large => parts.push(app_chunk_items),
        }
    }
    if !vendors_chunk_items.is_empty() {
        match chunk_size(&vendors_chunk_items) {
            ChunkSize::Small => remaining.extend(vendors_chunk_items),
            ChunkSize::Perfect => parts.push(vendors_chunk_items),
            ChunkSize::Large => {
                let mut map = FxIndexMap::<_, Vec<_>>::default();
                for item in vendors_chunk_items {
                    let ChunkItemOrBatchWithInfo::ChunkItem { asset_ident, .. } = &item else {
                        bail!("Batch items are not supported");
                    };
                    map.entry(package_name(asset_ident)).or_default().push(item);
                }
                for list in map.into_values() {
                    match chunk_size(&list) {
                        ChunkSize::Small => remaining.extend(list),
                        ChunkSize::Perfect | ChunkSize::Large => parts.push(list),
                    }
                }
            }
        }
    }
    if !remaining.is_empty() {
        parts.push(remaining);
    }
    Ok(parts)
}

/// Returns `true` if the given `ident` is app code.
fn is_app_code(ident: &str) -> bool {
    !ident.contains("/node_modules/")
}

/// Returns the package name of the given `ident`.
fn package_name(ident: &str) -> &str {
    static PACKAGE_NAME_REGEX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"/node_modules/((?:@[^/]+/)?[^/]+)").unwrap());
    if let Some(result) = PACKAGE_NAME_REGEX.find_iter(ident).last() {
        &result.as_str()["/node_modules/".len()..]
    } else {
        ""
    }
}

enum ChunkSize {
    Large,
    Perfect,
    Small,
}
