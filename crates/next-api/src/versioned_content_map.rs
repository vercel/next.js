use anyhow::Result;
use bincode::{Decode, Encode};
use next_core::{check_duplicates, emit_assets};
use rustc_hash::{FxHashMap, FxHashSet};
use turbo_frozenmap::FrozenSet;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    FxIndexSet, GcRoot, NonLocalValue, OperationValue, OperationVc, ResolvedVc, State,
    TryFlatJoinIterExt, TryJoinIterExt, Vc, debug::ValueDebugFormat, turbo_tasks, turbobail,
};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_core::{
    asset::{Asset, AssetContent},
    emitted_output::EmittedOutputAsset,
    output::{ExpandedOutputAssets, OptionOutputAsset, OutputAsset},
    source_map::{GenerateSourceMap, SourceMapType},
    version::OptionVersionedContent,
};
use turbopack_nodejs::ecmascript::node::entry::chunk_list_content::EcmascriptBuildNodeChunkListContent;

use crate::aggregate_hmr::{ServerHmrChunkList, ServerHmrChunkLists};

#[derive(Clone, PartialEq, Eq, ValueDebugFormat, Debug, NonLocalValue, Encode, Decode)]
struct MapEntry {
    assets_operation: OperationVc<ExpandedOutputAssets>,
    /// Precomputed map for quick access to output asset by filepath
    path_to_asset: FxHashMap<FileSystemPath, ResolvedVc<Box<dyn OutputAsset>>>,
}

// HACK: This is technically incorrect because `path_to_asset` contains `ResolvedVc`...
unsafe impl OperationValue for MapEntry {}

#[turbo_tasks::value(transparent, operation)]
struct OptionMapEntry(Option<MapEntry>);

#[derive(Clone, PartialEq, Eq, ValueDebugFormat, Debug, NonLocalValue)]
pub struct PathToOutputOperation(
    /// We need to use an operation for outputs as it's stored for later usage and we want to
    /// reconnect this operation when it's received from the map again.
    ///
    /// It may not be 100% correct for the key (`FileSystemPath`) to contain a `ResolvedVc` here,
    /// but it's impractical to make it an `OperationVc`/`OperationValue`, and it's unlikely to
    /// change/break?
    FxHashMap<FileSystemPath, ExpandedOutputAssetsOperationSet>,
);

/// The operations that produce the assets at one path.
#[derive(Clone, Default, PartialEq, Eq, ValueDebugFormat, Debug, NonLocalValue)]
struct ExpandedOutputAssetsOperationSet(FxIndexSet<GcRoot<ExpandedOutputAssets>>);

// HACK: This is technically incorrect because the map's key contains a `ResolvedVc`...
unsafe impl OperationValue for PathToOutputOperation {}

/// The pinned assets operation and the compute entry derived from it.
#[derive(Clone, PartialEq, Eq, ValueDebugFormat, Debug, NonLocalValue, OperationValue)]
struct ComputeEntry {
    assets_operation: GcRoot<ExpandedOutputAssets>,
    compute_entry: GcRoot<OptionMapEntry>,
}

// A precomputed map for quick access to output asset by filepath
type OutputOperationToComputeEntry = FxHashMap<OperationVc<ExpandedOutputAssets>, ComputeEntry>;

/// Tracks all the output assets produced in a session. This allows us to compute fine grained
/// change information which drives HMR sessions.
///
/// `serialization = "skip"` so that HMR sessions fully restart on each new session.
/// `evict = "never"` in order to ensure that we don't lose track of version state in the middle of
/// a session.
#[turbo_tasks::value(serialization = "skip", evict = "never")]
pub struct VersionedContentMap {
    // TODO: turn into a bi-directional multimap, ExpandedOutputAssets ->
    // FxIndexSet<FileSystemPath>

    // Because the cell is not serialized, these `State`s -- and the sets of invalidators
    // registered on them by `State::get` -- start out empty in every new session. A task that
    // restores clean would therefore serve stale entries forever, since it never re-runs and so
    // never re-registers its invalidator. Every `#[turbo_tasks::function]` that touches these
    // must be `session_dependent` so it re-executes once per session and rebuilds that wiring.
    //
    // Keep those accesses inside this file. A plain `async fn` helper reading a `State` runs in
    // its *caller's* task frame, which silently pushes the `session_dependent` obligation onto
    // every transitive caller.
    map_path_to_op: State<PathToOutputOperation>,
    map_op_to_compute_entry: State<OutputOperationToComputeEntry>,
}

impl VersionedContentMap {
    // NOTE(alexkirsz) This must not be a `#[turbo_tasks::function]` because it
    // should be a singleton for each project.
    pub fn new() -> ResolvedVc<Self> {
        VersionedContentMap {
            map_path_to_op: State::new(PathToOutputOperation(FxHashMap::default())),
            map_op_to_compute_entry: State::new(FxHashMap::default()),
        }
        .resolved_cell()
    }
}

#[turbo_tasks::value_impl]
impl VersionedContentMap {
    /// Lists the aggregate-HMR *entry* chunks under `root` whose path relative to `root` is one of
    /// `entry_paths`, with their
    /// [`VersionedContent`](turbopack_core::version::VersionedContent), sorted by path. Only
    /// Node.js chunk-list content is returned.
    ///
    /// Paths are filtered before any asset is read, so a pull only depends on the requested
    /// entries' assets, not on every server asset written so far.
    ///
    /// `map_path_to_op` is an `FxHashMap`, whose iteration order depends on
    /// bucket layout rather than insertion order, so the same set of paths can
    /// come out in a different order across calls. Since this map contains
    /// entries that span server and client contexts, changes for one context
    /// can shift the internals of the map, making iteration order different
    /// for the same set of paths.
    #[turbo_tasks::function(session_dependent)]
    pub async fn server_hmr_chunks_in_path(
        self: Vc<Self>,
        root: FileSystemPath,
        entry_paths: FrozenSet<RcStr>,
    ) -> Result<Vc<ServerHmrChunkLists>> {
        let this = self.await?;
        // `State::get` returns a lock guard, which can't be held across the
        // awaits below, so snapshot the keys and release it.
        let paths: Vec<FileSystemPath> = {
            let map = &this.map_path_to_op.get().0;
            map.keys().cloned().collect()
        };

        let mut chunks = paths
            .into_iter()
            .filter_map(|path| {
                let rel = RcStr::from(root.get_path_to(&path)?);
                entry_paths.contains(&rel).then_some((rel, path))
            })
            .map(async |(name, path)| {
                // Skip Redirect assets: they're symlinks with no file content,
                // so versioning them would bail with "not a file".
                let Some(asset) = *self.get_asset(path).await? else {
                    return Ok::<_, anyhow::Error>(None);
                };
                if !matches!(*asset.content().await?, AssetContent::File(_)) {
                    return Ok(None);
                }
                let content = asset.versioned_content().to_resolved().await?;

                // *Important*: only chunk lists are subscribed to. Individual chunks are already
                // covered by the chunk list that owns them, so including them here
                // would produce duplicate updates for the same change.
                let Some(versioned_content) =
                    ResolvedVc::try_downcast_type::<EcmascriptBuildNodeChunkListContent>(content)
                else {
                    return Ok(None);
                };

                Ok(Some(ServerHmrChunkList {
                    relative_path: name,
                    versioned_content,
                }))
            })
            .try_flat_join()
            .await?;
        chunks.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        Ok(Vc::cell(chunks))
    }

    /// Inserts output assets into the map and returns a completion that when
    /// awaited will emit the assets that were inserted.
    #[turbo_tasks::function(session_dependent)]
    pub async fn insert_output_assets(
        self: ResolvedVc<Self>,
        // Output assets to emit
        assets_operation: OperationVc<ExpandedOutputAssets>,
        node_root: FileSystemPath,
        client_relative_path: FileSystemPath,
        client_output_path: FileSystemPath,
    ) -> Result<()> {
        let this = self.await?;
        let compute_entry = compute_entry_operation(
            self,
            assets_operation,
            node_root,
            client_relative_path,
            client_output_path,
        );
        this.map_op_to_compute_entry.update_conditionally(|map| {
            if let Some(existing) = map.get(&assets_operation)
                && *existing.compute_entry == compute_entry
            {
                // No-op update.
                return false;
            }

            let tt = turbo_tasks();
            map.insert(
                assets_operation,
                ComputeEntry {
                    assets_operation: GcRoot::pin(tt.clone(), assets_operation),
                    compute_entry: GcRoot::pin(tt, compute_entry),
                },
            );
            true
        });
        Ok(())
    }

    /// Creates a [`MapEntry`] (a pre-computed map for optimized lookup) for an output assets
    /// operation. When assets change, map_path_to_op is updated.
    #[turbo_tasks::function(session_dependent)]
    async fn compute_entry(
        &self,
        assets_operation: OperationVc<ExpandedOutputAssets>,
        node_root: FileSystemPath,
        client_relative_path: FileSystemPath,
        client_output_path: FileSystemPath,
    ) -> Result<Vc<OptionMapEntry>> {
        let entries = get_entries(assets_operation)
            .read_strongly_consistent()
            .await
            // Any error should result in an empty list, which removes all assets from the map
            .ok();

        // Emitted files can share a path across endpoints without sharing content.
        let mut shared_emitted_files = Vec::new();
        self.map_path_to_op.update_conditionally(|map| {
            let mut changed = false;

            let tt = turbo_tasks();

            // get current map's keys, subtract keys that don't exist in operation
            let mut stale_assets = map.0.keys().cloned().collect::<FxHashSet<_>>();

            for (k, asset) in entries.iter().flatten() {
                let set = &mut map.0.entry(k.clone()).or_default().0;
                let inserted = !set.contains(&assets_operation);
                if inserted {
                    set.insert(GcRoot::pin(tt.clone(), assets_operation));
                }
                if ResolvedVc::try_downcast_type::<EmittedOutputAsset>(*asset).is_some()
                    && set.len() > 1
                {
                    let ops = set.iter().map(|pin| **pin).collect::<Vec<_>>();
                    shared_emitted_files.push((k.clone(), *asset, ops));
                }
                stale_assets.remove(k);
                changed = changed || inserted;
            }

            // Make more efficient with reverse map. Removing the entry drops its pin.
            for k in &stale_assets {
                let removed = map
                    .0
                    .get_mut(k)
                    // guaranteed
                    .unwrap()
                    .0
                    .swap_remove(&assets_operation);
                changed = changed || removed
            }
            changed
        });

        // Make sure all written client assets are up-to-date
        emit_assets(
            assets_operation.connect(),
            node_root.clone(),
            client_relative_path,
            client_output_path,
        )
        .as_side_effect()
        .await?;
        // Dev emits endpoints separately; also compare shared emitted files across endpoints
        // using keyed lookups so unrelated asset changes in other endpoints don't invalidate this.
        // Each endpoint compares against the first earlier live endpoint (or, if none earlier is
        // live, against all later endpoints). Falling through stale earlier entries handles the
        // race where a former representative drops `path` in `get_entries` before its own
        // `compute_entry` removes it from `map_path_to_op`, while keeping steady-state work O(N).
        for (path, asset, ops) in shared_emitted_files {
            let pos = ops
                .iter()
                .position(|&op| op == assets_operation)
                .unwrap_or(ops.len());
            let mut assets = vec![asset];
            let mut found_earlier_representative = false;
            for &op in &ops[..pos] {
                if let Ok(Some(other)) = get_entries(op).read_strongly_consistent().get(&path).await
                {
                    if *other != asset {
                        assets.push(*other);
                    }
                    found_earlier_representative = true;
                    break;
                }
            }
            if !found_earlier_representative {
                for &op in ops.get(pos + 1..).unwrap_or_default() {
                    if let Ok(Some(other)) =
                        get_entries(op).read_strongly_consistent().get(&path).await
                        && *other != asset
                    {
                        assets.push(*other);
                    }
                }
            }
            if assets.len() > 1 {
                check_duplicates(&path, &assets, &node_root).await?;
            }
        }
        let map_entry = Vc::cell(Some(MapEntry {
            assets_operation,
            path_to_asset: entries.as_deref().cloned().unwrap_or_default(),
        }));
        Ok(map_entry)
    }

    #[turbo_tasks::function]
    pub async fn get(self: Vc<Self>, path: FileSystemPath) -> Result<Vc<OptionVersionedContent>> {
        Ok(Vc::cell(match *self.get_asset(path).await? {
            Some(asset) => Some(asset.versioned_content().to_resolved().await?),
            None => None,
        }))
    }

    #[turbo_tasks::function]
    pub async fn get_source_map(
        self: Vc<Self>,
        path: FileSystemPath,
        section: Option<RcStr>,
        ty: SourceMapType,
    ) -> Result<Vc<FileContent>> {
        let Some(asset) = &*self.get_asset(path.clone()).await? else {
            return Ok(FileContent::NotFound.cell());
        };

        if let Some(generate_source_map) =
            ResolvedVc::try_sidecast::<Box<dyn GenerateSourceMap>>(*asset)
        {
            Ok(if let Some(section) = section {
                generate_source_map.by_section(section, ty)
            } else {
                generate_source_map.generate_source_map(ty)
            })
        } else {
            turbobail!("no source map for path {path}");
        }
    }

    #[turbo_tasks::function]
    pub async fn get_asset(self: Vc<Self>, path: FileSystemPath) -> Result<Vc<OptionOutputAsset>> {
        let result = self.raw_get(path.clone()).await?;
        if let Some(MapEntry {
            assets_operation: _,
            path_to_asset,
        }) = &*result
            && let Some(&asset) = path_to_asset.get(&path)
        {
            return Ok(Vc::cell(Some(asset)));
        }

        Ok(Vc::cell(None))
    }

    #[turbo_tasks::function(session_dependent)]
    pub async fn keys_in_path(&self, root: FileSystemPath) -> Result<Vc<Vec<RcStr>>> {
        let keys = {
            let map = &self.map_path_to_op.get().0;
            map.keys().cloned().collect::<Vec<_>>()
        };
        let keys = keys
            .into_iter()
            .filter_map(|path| root.get_path_to(&path).map(RcStr::from))
            .collect();
        Ok(Vc::cell(keys))
    }

    #[turbo_tasks::function(session_dependent)]
    fn raw_get(&self, path: FileSystemPath) -> Vc<OptionMapEntry> {
        let assets = {
            let map = &self.map_path_to_op.get().0;
            map.get(&path).and_then(|m| m.0.first().map(|pin| **pin))
        };
        let Some(assets) = assets else {
            return Vc::cell(None);
        };
        // Need to reconnect the operation to the map
        let _ = assets.connect();

        let compute_entry = {
            let map = self.map_op_to_compute_entry.get();
            map.get(&assets).map(|entry| *entry.compute_entry)
        };
        let Some(compute_entry) = compute_entry else {
            return Vc::cell(None);
        };
        compute_entry.connect()
    }
}

#[turbo_tasks::value(transparent, cell = "keyed")]
struct GetEntriesResult(FxHashMap<FileSystemPath, ResolvedVc<Box<dyn OutputAsset>>>);

#[turbo_tasks::function(operation, root)]
async fn get_entries(assets: OperationVc<ExpandedOutputAssets>) -> Result<Vc<GetEntriesResult>> {
    let assets_ref = assets.connect().await?;
    let mut entries = FxHashMap::with_capacity_and_hasher(assets_ref.len(), Default::default());
    for (path, asset) in assets_ref
        .iter()
        .map(async |&asset| Ok((asset.path().owned().await?, asset)))
        .try_join()
        .await?
    {
        entries.entry(path).or_insert(asset);
    }
    Ok(Vc::cell(entries))
}

#[turbo_tasks::function(operation, root)]
fn compute_entry_operation(
    map: ResolvedVc<VersionedContentMap>,
    assets_operation: OperationVc<ExpandedOutputAssets>,
    node_root: FileSystemPath,
    client_relative_path: FileSystemPath,
    client_output_path: FileSystemPath,
) -> Vc<OptionMapEntry> {
    map.compute_entry(
        assets_operation,
        node_root,
        client_relative_path,
        client_output_path,
    )
}
