use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use rustc_hash::FxHashMap;
use tracing::{Instrument, Level, Span};
use turbo_rcstr::RcStr;
use turbo_tasks::{
    NonLocalValue, ReadRef, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt, ValueToString, Vc,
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
    nft::{
        AllRoutesTracingExcludes, EndpointTraceResult, TracedModuleDataIdents,
        tracing_exclude_glob, tracing_exclude_glob_all_routes,
    },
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
    /// The path of the per-route prerender manifest the route module loads at runtime, relative to
    /// `.next/server`. See [`app_prerender_manifest_path`].
    prerender_manifest_path: Option<RcStr>,

    traced_files: ResolvedVc<EndpointTraceResult>,
}

#[turbo_tasks::value_impl]
impl NftJsonAsset {
    #[turbo_tasks::function]
    pub fn new(
        project: ResolvedVc<Project>,
        page_name: Option<RcStr>,
        prerender_manifest_path: Option<RcStr>,
        chunk: ResolvedVc<Box<dyn OutputAsset>>,
        additional_assets: Vec<ResolvedVc<Box<dyn OutputAsset>>>,
        traced_files: ResolvedVc<EndpointTraceResult>,
    ) -> Vc<Self> {
        NftJsonAsset {
            chunk,
            project,
            additional_assets,
            page_name,
            prerender_manifest_path,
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

            // Collect referenced chunks (e.g. dynamic imports, etc).
            let all_assets = all_assets_from_entries_filtered(
                Vc::cell(entries),
                Some(client_root.clone()),
                exclude_glob.await?.map(|v| *v),
            )
            .await?;

            let traced_files = this.traced_files.await?;
            let module_idents = traced_files.module_idents.keyed_reader().await?;

            let asset_result = all_assets
                .iter()
                .filter(|a| **a != chunk)
                .map(async |v| {
                    let content = v.content().to_resolved().await?;
                    let path = v.path().owned().await?;
                    let hash = content
                        .hash(hash_salt, HashAlgorithm::Xxh3Hash128Hex)
                        .owned()
                        .await?;
                    let symlink_target = symlink_target(&*content.await?);
                    if path.has_extension(".map") {
                        return Ok(None);
                    }
                    Ok(Some((path, hash, symlink_target)))
                })
                .try_flat_join()
                .await?;

            // Most traced modules are shared by many NFT files (e.g. everything traced from a
            // root layout), so their paths and hashes are read from one map for the whole module
            // graph, instead of calling a task per module and NFT file.
            let exclude_glob =
                match &*tracing_exclude_glob_all_routes(project_path.clone(), next_config).await? {
                    AllRoutesTracingExcludes::None => Some(None),
                    AllRoutesTracingExcludes::Glob(glob) => Some(Some(**glob)),
                    AllRoutesTracingExcludes::Unknown => None,
                };
            let module_files = match exclude_glob {
                Some(exclude_glob) => Some(
                    traced_module_nft_files(*traced_files.module_idents, hash_salt, exclude_glob)
                        .keyed_reader()
                        .await?,
                ),
                None => None,
            };

            // Modules missing from the map (excluded from some route, or failed to hash) are
            // hashed by this NFT file itself. Only modules that are part of this trace (after
            // excludes) are hashed, so excluded files are never read.
            let mut module_result = Vec::with_capacity(traced_files.modules.len());
            let mut uncached_modules = Vec::new();
            for &module in &traced_files.modules {
                if let Some(file) = module_files.as_ref().and_then(|files| files.get(&module)) {
                    module_result.push(Some((
                        file.path.clone(),
                        file.hash.clone(),
                        file.symlink_target.clone(),
                    )));
                } else {
                    uncached_modules.push((module_result.len(), module));
                    module_result.push(None);
                }
            }
            let uncached_result = uncached_modules
                .into_iter()
                .map(async |(index, module)| {
                    let ident = module_idents
                        .get(&module)
                        .context("missing path for module")?;
                    let entry = traced_module_nft_entry(*module, hash_salt).await?;
                    Ok((
                        index,
                        (
                            ident.path.clone(),
                            entry.hash.clone(),
                            entry.symlink_target.clone(),
                        ),
                    ))
                })
                .try_join()
                .await?;
            for (index, entry) in uncached_result {
                module_result[index] = Some(entry);
            }

            let mut result = asset_result;
            result.reserve(module_result.len());
            for entry in module_result {
                let entry = entry.context("missing NFT entry for module")?;
                if !entry.0.has_extension(".map") {
                    result.push(entry);
                }
            }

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
            // build has finished tracing, so there is no content to hash yet, the adapter hashes
            // them instead.
            if let Some(manifest_path) = &this.prerender_manifest_path {
                let server_dir = this.project.node_root().await?.join("server")?;
                nft_json.add_unhashed(server_dir.join(manifest_path)?)?;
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
/// This is one task per module, so that the module is read and hashed only once, by
/// [`traced_module_nft_files`] or by the NFT files that include a module missing from it. Modules
/// matching any route's `outputFileTracingExcludes` are only read when an NFT file actually
/// includes them, so files excluded from every trace are never read.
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

/// The path, hash and symlink target of a traced module, see [`traced_module_nft_files`].
#[derive(Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
struct TracedModuleNftFile {
    path: FileSystemPath,
    hash: RcStr,
    symlink_target: Option<FileSystemPath>,
}

#[turbo_tasks::value(transparent, cell = "keyed")]
struct TracedModuleNftFiles(FxHashMap<ResolvedVc<Box<dyn Module>>, TracedModuleNftFile>);

/// The NFT entries of the traced modules of a module graph.
///
/// NFT files read their entries from this keyed cell, so an NFT file depends on one cell (narrowed
/// to the modules it includes) instead of calling a task per module. Most traced modules are
/// shared by many NFT files, and on warm builds every re-executed NFT file would otherwise have to
/// restore and read each of those tasks again.
///
/// Modules matching `exclude_glob` (the files excluded from any route, see
/// [`tracing_exclude_glob_all_routes`]) are left out and never read here. NFT files that do include
/// them hash them through [`traced_module_nft_entry`] themselves. Other modules of the graph are
/// hashed here even if no NFT file ends up including them. When the excluded files are unknown,
/// NFT files don't use this map at all.
///
/// Modules that fail to hash are left out too, so only the NFT files that include them report the
/// error (through [`traced_module_nft_entry`]), instead of every NFT file failing.
#[turbo_tasks::function]
async fn traced_module_nft_files(
    module_idents: Vc<TracedModuleDataIdents>,
    hash_salt: Vc<RcStr>,
    exclude_glob: Option<Vc<Glob>>,
) -> Result<Vc<TracedModuleNftFiles>> {
    let exclude_glob = if let Some(exclude_glob) = exclude_glob {
        Some(exclude_glob.await?)
    } else {
        None
    };
    let module_idents = module_idents.await?;
    let files = module_idents
        .iter()
        .filter(|(_, ident)| {
            !exclude_glob
                .as_ref()
                .is_some_and(|glob| glob.matches(&ident.path.path))
        })
        .map(async |(&module, ident)| {
            let Ok(entry) = traced_module_nft_entry(*module, hash_salt).await else {
                return Ok(None);
            };
            Ok(Some((
                module,
                TracedModuleNftFile {
                    path: ident.path.clone(),
                    hash: entry.hash.clone(),
                    symlink_target: entry.symlink_target.clone(),
                },
            )))
        })
        .try_flat_join()
        .await?;
    Ok(Vc::cell(files.into_iter().collect()))
}

fn symlink_target(content: &AssetContent) -> Option<FileSystemPath> {
    match content {
        AssetContent::File(_) => None,
        AssetContent::Redirect(content) => Some(content.target.clone()),
    }
}

/// The path, relative to the server output directory (`.next/server`), of the per-route prerender
/// manifest that an App Router route module loads at runtime. These live in their own `manifests/`
/// tree, so that no route can write prerendered output to the same path.
///
/// `pathname` is the route's `AppPath` (`AppEntry::pathname`, i.e. `AppPath::from(page)`), which
/// is shared by all the app pages serving the route (a page and its parallel slots), so they share
/// one manifest. Routable `_`-prefixed folders (`%5F`) are decoded.
///
/// Like `page_client-reference-manifest.js`, the file is named after the leaf of the app page
/// `original_name` (`AppEntry::original_name`): `page_prerender-manifest.json` for pages,
/// `route_prerender-manifest.json` for route handlers.
///
/// This must match `getPrerenderManifestRoutePath`
/// (`packages/next/src/shared/lib/page-path/prerender-manifest-route-path.ts`).
pub fn app_prerender_manifest_path(pathname: &str, original_name: &str) -> Result<RcStr> {
    let leaf = original_name.rsplit('/').next().unwrap_or_default();
    if leaf != "page" && leaf != "route" {
        bail!("expected an app page ending in /page or /route, got {original_name}");
    }
    let route = pathname.replace("%5F", "_");
    let dir = if route == "/" { "" } else { &route };
    Ok(format!("manifests/app{dir}/{leaf}_prerender-manifest.json").into())
}

/// Like [`app_prerender_manifest_path`], for a Pages Router route. `pathname` is the route, e.g.
/// `/blog` for `pages/blog/index`. Pages routes get one manifest each, in the directory
/// `normalizePagePath(route)`, always named `page_prerender-manifest.json`. That is derived from
/// the route rather than from the location of the entry file, because the two can differ (e.g. the
/// entry of `pages/index/[slug]` is `pages/index/index/[slug].js`).
pub fn pages_prerender_manifest_path(pathname: &str) -> RcStr {
    format!(
        "manifests/pages{}/page_prerender-manifest.json",
        normalize_page_path(pathname)
    )
    .into()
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
