use anyhow::{Context, Result};
use tracing::{Instrument, Level, Span};
use turbo_rcstr::RcStr;
use turbo_tasks::{
    ReadRef, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt, ValueToString, Vc,
    graph::{AdjacencyMap, GraphTraversal, Visit},
};
use turbo_tasks_fs::{File, FileContent, FileSystem, FileSystemPath, glob::Glob};
use turbo_tasks_hash::HashAlgorithm;
use turbopack_core::{
    asset::{Asset, AssetContent},
    file_source::FileSource,
    module::Module,
    output::{OutputAsset, OutputAssets, OutputAssetsReference},
};

use crate::{
    nft::{EndpointTraceResult, tracing_exclude_glob},
    nft_json_builder::NftJsonBuilder,
    project::Project,
};

/// A json file that produces references to all files that are needed by the given module
/// at runtime. This will include, for example, node native modules, unanalyzable packages,
/// client side chunks, etc.
///
/// With this file, users can determine the minimum set of files that are needed alongside
/// their bundle.
#[turbo_tasks::value]
pub struct NftJsonAsset {
    project: ResolvedVc<Project>,
    /// The chunk for which the asset is being generated
    chunk: ResolvedVc<Box<dyn OutputAsset>>,
    /// Additional assets to include in the nft json. This can be used to manually collect assets
    /// that are known to be required but are not in the graph yet, for whatever reason.
    ///
    /// An example of this is the two-phase approach used by the `ClientReferenceManifest` in
    /// next.js.
    additional_assets: Vec<ResolvedVc<Box<dyn OutputAsset>>>,
    // The page name, e.g. `pages/index` or `app/route1`
    page_name: Option<RcStr>,

    traced_files: ResolvedVc<EndpointTraceResult>,
}

#[turbo_tasks::value_impl]
impl NftJsonAsset {
    #[turbo_tasks::function]
    pub fn new(
        project: ResolvedVc<Project>,
        page_name: Option<RcStr>,
        chunk: ResolvedVc<Box<dyn OutputAsset>>,
        additional_assets: Vec<ResolvedVc<Box<dyn OutputAsset>>>,
        traced_files: ResolvedVc<EndpointTraceResult>,
    ) -> Vc<Self> {
        NftJsonAsset {
            chunk,
            project,
            additional_assets,
            page_name,
            traced_files,
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for NftJsonAsset {}

#[turbo_tasks::value_impl]
impl OutputAsset for NftJsonAsset {
    #[turbo_tasks::function]
    async fn path(&self) -> Result<Vc<FileSystemPath>> {
        let path = self.chunk.path().await?;
        Ok(path
            .fs
            .root()
            .await?
            .join(&format!("{}.nft.json", path.path))?
            .cell())
    }
}

#[turbo_tasks::value_impl]
impl Asset for NftJsonAsset {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        let this = &*self.await?;
        let span = tracing::info_span!(
            "output file tracing",
            path = display(self.path().to_string().await?)
        );
        async move {
            let project_path = this.project.project_path().owned().await?;

            let next_config = this.project.next_config();
            // Resolve once: passing an unresolved `Vc` to a task function resolves it again on
            // every call, and this is called for every traced module of every NFT file.
            let hash_salt = *next_config.output_hash_salt().to_resolved().await?;

            let client_root = this.project.client_fs().root();
            let client_root = client_root.owned().await?;

            let nft_path = self.path().owned().await?;
            let mut nft_json = NftJsonBuilder::new(this.project, &nft_path).await?;

            let chunk = this.chunk;
            let entries = this
                .additional_assets
                .iter()
                .copied()
                .chain(std::iter::once(chunk))
                .collect();

            let exclude_glob =
                tracing_exclude_glob(this.page_name.clone(), project_path.clone(), next_config);

            enum AssetOrModule {
                Asset(ResolvedVc<Box<dyn OutputAsset>>),
                Module(ResolvedVc<Box<dyn Module>>),
            }

            // Collect referenced chunks (e.g. dynamic imports, etc).
            let all_assets = all_assets_from_entries_filtered(
                Vc::cell(entries),
                Some(client_root.clone()),
                exclude_glob.await?.map(|v| *v),
            )
            .await?;

            let traced_files = this.traced_files.await?;
            let module_idents = traced_files.module_idents.keyed_reader().await?;

            let result = all_assets
                .iter()
                .filter(|a| **a != chunk)
                .copied()
                .map(AssetOrModule::Asset)
                .chain(
                    traced_files
                        .modules
                        .iter()
                        .copied()
                        .map(AssetOrModule::Module),
                )
                .map(async |referenced| {
                    let (referenced_chunk_path, hash, symlink_target) = match referenced {
                        AssetOrModule::Asset(v) => {
                            let content = v.content().to_resolved().await?;
                            (
                                v.path().owned().await?,
                                content
                                    .hash(hash_salt, HashAlgorithm::Xxh3Hash128Hex)
                                    .owned()
                                    .await?,
                                symlink_target(&*content.await?),
                            )
                        }
                        AssetOrModule::Module(v) => {
                            let ident = module_idents.get(&v).context("missing path for module")?;
                            // Only modules that are part of this trace (after excludes) are hashed,
                            // so excluded files are never read.
                            let entry = traced_module_nft_entry(*v, hash_salt).await?;
                            (
                                ident.path.clone(),
                                entry.hash.clone(),
                                entry.symlink_target.clone(),
                            )
                        }
                    };

                    if referenced_chunk_path.has_extension(".map") {
                        return Ok(None);
                    }

                    Ok(Some((referenced_chunk_path, hash, symlink_target)))
                })
                .try_flat_join()
                .await?;

            for (path, hash, symlink_target) in result {
                nft_json.add_with_symlink_target(path, hash, symlink_target.as_ref())?;
            }

            for file_path in &traced_files.includes {
                let content = FileSource::new(file_path.clone()).content();
                let hash = content
                    .hash(hash_salt, HashAlgorithm::Xxh3Hash128Hex)
                    .owned()
                    .await?;
                let content = content.await?;
                nft_json.add(file_path.clone(), hash, &content)?;
            }

            // The prerender manifests are written after Turbopack runs, so they are not part of
            // the module graph and can't be discovered by tracing. They are also written after the
            // build has finished tracing, so there is no content to hash yet.
            //
            // This has to match `getPrerenderManifestRouteDir` in Next.js.
            if let Some(page_name) = this.page_name.as_deref()
                && let Some(route_dir) = prerender_manifest_route_dir(page_name)
            {
                let server_dir = this.project.node_root().await?.join("server")?;
                nft_json.add_unhashed(
                    server_dir.join(&format!("{route_dir}/prerender-manifest.json"))?,
                )?;
            }
            // We can't just add this into "files" because Next.js sometimes decides to delete
            // output files such as `.next/server/pages/index.js` if that page was prerendered and
            // is fully static. An alternative would be to postprocess the nft file so that
            // non-adapter consumers (which includes output:standalone) don't experience a breaking
            // change, but instead we just add it as a separate field that only build-complete
            // reads.
            let entry_hash = chunk
                .content()
                .hash(hash_salt, HashAlgorithm::Xxh3Hash128Hex)
                .owned()
                .await?;
            let json = serde_json::to_string(&nft_json.into_json(Some(entry_hash)))?;

            Ok(AssetContent::file(
                FileContent::Content(File::from(json)).cell(),
            ))
        }
        .instrument(span)
        .await
    }
}

/// What an NFT file needs to know about a traced module.
#[turbo_tasks::value(shared)]
struct TracedModuleNftEntry {
    /// The hash of the module's source content.
    hash: RcStr,
    /// The target, if the module's source is a symlink.
    symlink_target: Option<FileSystemPath>,
}

/// Reads and hashes the source of a traced module.
///
/// This is one task per module, so that every NFT file that includes the module depends on it
/// through a single call. The module's content is only read when an NFT file actually includes the
/// module, so modules excluded from every trace are never read.
#[turbo_tasks::function]
async fn traced_module_nft_entry(
    module: ResolvedVc<Box<dyn Module>>,
    hash_salt: Vc<RcStr>,
) -> Result<Vc<TracedModuleNftEntry>> {
    let source = module
        .source()
        .await?
        .context("NFT module has no content")?;
    let content = source.content();
    let hash = content
        .hash(hash_salt, HashAlgorithm::Xxh3Hash128Hex)
        .owned()
        .await?;
    Ok(TracedModuleNftEntry {
        hash,
        symlink_target: symlink_target(&*content.await?),
    }
    .cell())
}

fn symlink_target(content: &AssetContent) -> Option<FileSystemPath> {
    match content {
        AssetContent::File(_) => None,
        AssetContent::Redirect(content) => Some(content.target.clone()),
    }
}

/// The directory, relative to the server output directory (`.next/server`), of the per-route
/// `prerender-manifest.json` that the route module for `page_name` loads at runtime. These live in
/// their own `manifests/` tree, so that no route can write prerendered output to the same
/// path. `page_name` is the entry's function name: `app/` or `pages/` followed by the route's
/// source path, e.g. `app/(group)/foo/@slot/page` or `pages/blog/index`. Returns `None` for
/// entries that don't load one.
///
/// The directory is derived from the route rather than from the location of the entry file,
/// because the two can differ (e.g. the entry of `pages/index/[slug]` is
/// `pages/index/index/[slug].js`).
///
/// This must match `getPrerenderManifestRouteDir`
/// (`packages/next/src/shared/lib/page-path/prerender-manifest-route-path.ts`).
fn prerender_manifest_route_dir(page_name: &str) -> Option<String> {
    if let Some(app_page) = page_name.strip_prefix("app/") {
        // Several app paths can serve the same route (a page and its parallel slots). They share
        // one manifest at the normalized route path (`normalizeAppPath`).
        let segments = app_page
            .split('/')
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let route = segments
            .iter()
            .enumerate()
            .filter(|&(index, segment)| {
                let is_group = segment.starts_with('(') && segment.ends_with(')');
                let is_parallel = segment.starts_with('@');
                let is_leaf =
                    index == segments.len() - 1 && (*segment == "page" || *segment == "route");
                !is_group && !is_parallel && !is_leaf
            })
            .map(|(_, segment)| format!("/{}", segment.replace("%5F", "_")))
            .collect::<String>();
        Some(format!("manifests/app{route}"))
    } else if matches!(page_name, "pages/_app" | "pages/_document") {
        // Not route modules, they never load one.
        None
    } else {
        // Pages routes get one each, at `normalizePagePath(route)`.
        page_name.strip_prefix("pages/").map(|source| {
            format!(
                "manifests/pages{}",
                normalize_page_path(pages_route(&format!("/{source}")))
            )
        })
    }
}

/// The route of a Pages Router source path, e.g. `/blog/index` -> `/blog`, `/index` -> `/`.
fn pages_route(source: &str) -> &str {
    if source == "/index" {
        "/"
    } else {
        source.strip_suffix("/index").unwrap_or(source)
    }
}

/// Port of `normalizePagePath` (`packages/next/src/shared/lib/page-path/normalize-page-path.ts`).
fn normalize_page_path(route: &str) -> String {
    if route == "/" {
        "/index".to_string()
    } else if (route == "/index" || route.starts_with("/index/")) && !is_dynamic_route(route) {
        format!("/index{route}")
    } else {
        route.to_string()
    }
}

/// Whether `route` is dynamic, like `isDynamicRoute` in its default (strict) mode: some segment
/// is a whole `[param]` (`/\/\[[^/]+\](?=\/|$)/`). Mixed segments like `foo[bar]` are not.
fn is_dynamic_route(route: &str) -> bool {
    route
        .split('/')
        .any(|segment| segment.len() > 2 && segment.starts_with('[') && segment.ends_with(']'))
}

/// Walks the asset graph from multiple assets and collect all referenced
/// assets, but filters out all client assets and glob matches.
#[turbo_tasks::function]
async fn all_assets_from_entries_filtered(
    entries: Vc<OutputAssets>,
    client_root: Option<FileSystemPath>,
    exclude_glob: Option<Vc<Glob>>,
) -> Result<Vc<OutputAssets>> {
    let exclude_glob = if let Some(exclude_glob) = exclude_glob {
        Some(exclude_glob.await?)
    } else {
        None
    };
    let emit_spans = tracing::enabled!(Level::INFO);
    Ok(Vc::cell(
        AdjacencyMap::new()
            .visit(
                entries
                    .await?
                    .iter()
                    .map(async |asset| {
                        Ok((
                            *asset,
                            if emit_spans {
                                // INVALIDATION: we don't need to invalidate the list of assets when
                                // the span name changes
                                Some(asset.path_string().untracked().await?)
                            } else {
                                None
                            },
                        ))
                    })
                    .try_join()
                    .await?,
                OutputAssetFilteredVisit {
                    client_root,
                    exclude_glob,
                    emit_spans,
                },
            )
            .await
            .completed()?
            .into_postorder_topological()
            .map(|n| n.0)
            .collect(),
    ))
}

struct OutputAssetFilteredVisit {
    client_root: Option<FileSystemPath>,
    exclude_glob: Option<ReadRef<Glob>>,
    emit_spans: bool,
}
impl Visit<(ResolvedVc<Box<dyn OutputAsset>>, Option<ReadRef<RcStr>>)>
    for OutputAssetFilteredVisit
{
    type EdgesIntoIter = Vec<(
        (ResolvedVc<Box<dyn OutputAsset>>, Option<ReadRef<RcStr>>),
        (),
    )>;
    type EdgesFuture = impl Future<Output = Result<Self::EdgesIntoIter>>;

    fn edges(
        &mut self,
        node: &(ResolvedVc<Box<dyn OutputAsset>>, Option<ReadRef<RcStr>>),
    ) -> Self::EdgesFuture {
        let client_root = self.client_root.clone();
        let exclude_glob: Option<ReadRef<Glob>> = self.exclude_glob.clone();
        get_referenced_server_assets(self.emit_spans, node.0, client_root, exclude_glob)
    }

    fn span(
        &mut self,
        node: &(ResolvedVc<Box<dyn OutputAsset>>, Option<ReadRef<RcStr>>),
        _edge: Option<&()>,
    ) -> tracing::Span {
        if let Some(ident) = &node.1 {
            tracing::trace_span!("asset", name = display(ident))
        } else {
            Span::current()
        }
    }
}

/// Computes the list of all chunk children of a given chunk, but filters out all client assets and
/// glob matches.
async fn get_referenced_server_assets(
    emit_spans: bool,
    asset: ResolvedVc<Box<dyn OutputAsset>>,
    client_root: Option<FileSystemPath>,
    exclude_glob: Option<ReadRef<Glob>>,
) -> Result<
    Vec<(
        (ResolvedVc<Box<dyn OutputAsset>>, Option<ReadRef<RcStr>>),
        (),
    )>,
> {
    let refs = asset.references().all_assets().await?;

    refs.iter()
        .map(async |asset| {
            let asset_path = asset.path().await?;

            if let Some(client_root) = &client_root
                && asset_path.is_inside_ref(client_root)
            {
                return Ok(None);
            }

            if exclude_glob
                .as_ref()
                .is_some_and(|g| g.matches(&asset_path.path))
            {
                return Ok(None);
            }

            Ok(Some((
                (
                    *asset,
                    if emit_spans {
                        // INVALIDATION: we don't need to invalidate the list of assets when the
                        // span name changes
                        Some(asset.path_string().untracked().await?)
                    } else {
                        None
                    },
                ),
                (),
            )))
        })
        .try_flat_join()
        .await
}
