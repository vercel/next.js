use anyhow::{Context, Result, bail};
use smallvec::SmallVec;
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    FxIndexMap, FxIndexSet, OrderedAutoMap, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt,
    ValueToString, ValueToStringRef, Vc,
};
use turbopack_core::{
    chunk::{ChunkGroupResult, ChunkingContext, availability_info::AvailabilityInfo},
    ident::AssetIdent,
    module::Module,
    module_graph::{
        ModuleGraph,
        chunk_group_info::{ChunkGroupInfo, ChunkGroupKey, ChunkGroupKind},
        module_batch::ChunkableModuleOrBatch,
    },
    output::{OutputAsset, OutputAssets, OutputAssetsWithReferenced},
};
use turbopack_ecmascript::async_chunk::proxy::activation_key_from_chunk_path;

use crate::{
    next_client_reference::{
        CLIENT_MERGE_TAG, ClientReference, ClientReferenceType, RSC_MERGE_TAG, SSR_MERGE_TAG,
        visit_client_reference::ClientReferenceGraphResult,
    },
    next_server_component::server_component_module::NextServerComponentModule,
};

fn is_isolated_merged_group_for_parent(
    kind: &ChunkGroupKind,
    parent_indices: &FxIndexSet<u32>,
    merge_tag: &RcStr,
) -> bool {
    matches!(
        kind,
        ChunkGroupKind::IsolatedMerged {
            parent,
            merge_tag: group_merge_tag,
        } if group_merge_tag == merge_tag && parent_indices.contains(&(*parent as u32))
    )
}

/// A client reference, the module it is reached from, and the server component that owns it (if
/// any).
#[derive(Clone, Copy)]
struct ClientReferenceWithContext {
    /// The module that is chunked for this client reference.
    entry_module: ResolvedVc<Box<dyn Module>>,
    /// The module the client reference is reached from.
    source_module: ResolvedVc<Box<dyn Module>>,
    /// The server component this client reference belongs to, if it belongs to one. Framework
    /// references do not.
    server_component: Option<ResolvedVc<Box<dyn Module>>>,
}

/// Returns the keys of the graph-derived isolated merged groups (tagged `merge_tag`) that chunk
/// `references`. Chunking looks the groups up by key, so their entries come from the graph.
async fn derived_isolated_merged_groups(
    chunk_group_info: Vc<ChunkGroupInfo>,
    references: &[ClientReferenceWithContext],
    merge_tag: &RcStr,
) -> Result<SmallVec<[ChunkGroupKey; 1]>> {
    let mut groups = FxIndexMap::default();

    for &ClientReferenceWithContext {
        entry_module,
        source_module,
        server_component,
    } in references
    {
        let source_groups = chunk_group_info
            .get_chunk_groups_for_module(*source_module)
            .await?;
        let source_indices = source_groups
            .iter()
            .map(|group| group.index)
            .collect::<FxIndexSet<_>>();
        let parent_indices = if let Some(server_component) = server_component {
            let groups = chunk_group_info
                .get_chunk_groups_for_module(*server_component)
                .await?;
            let [group] = groups.as_slice() else {
                bail!(
                    "expected exactly one chunk group for server component {}, found {}",
                    server_component.ident().to_string().await?,
                    groups.len(),
                );
            };
            let server_component_index = group.index;
            let mut indices = FxIndexSet::default();
            if source_indices.contains(&server_component_index) {
                indices.insert(server_component_index);
            }
            // A reference may be imported both directly and through async chunks inside its server
            // component.
            // Follow async importer ancestry, not every group containing the shared proxy:
            // unrelated pages' merged groups can also contain other client entries.
            for group in source_groups.iter() {
                if let ChunkGroupKind::Async(module) = &group.kind
                    && chunk_group_info
                        .get_async_loader_ancestor_chunk_groups(**module)
                        .await?
                        .contains(&server_component_index)
                {
                    indices.insert(group.index);
                }
            }
            indices
        } else {
            // These are the framework-level references, fall back to the source module's groups.
            source_indices
        };
        if parent_indices.is_empty() {
            let error = anyhow::anyhow!("source chunk groups have no eligible parent");
            // ast-grep-ignore: no-context-format
            return Err(error.context(format!(
                "could not select graph-derived isolated merged groups for {}",
                entry_module.ident().to_string().await?,
            )));
        }

        let mut found = false;
        for group in chunk_group_info
            .get_chunk_groups_for_module(*entry_module)
            .await?
            .iter()
        {
            if is_isolated_merged_group_for_parent(&group.kind, &parent_indices, merge_tag) {
                found = true;
                if !groups.contains_key(&group.index) {
                    let key = group
                        .kind
                        .key()
                        .context("isolated merged chunk groups always have a key")?;
                    groups.insert(group.index, key);
                }
            }
        }
        if !found {
            bail!(
                "could not find a graph-derived isolated merged group for {}",
                entry_module.ident().to_string().await?,
            );
        }
    }

    Ok(groups.into_values().collect())
}

/// Groups client references by the server component that owns them. Framework references go into
/// the first layout segment. Endpoints without layout segments (Route Handlers) have none, so their
/// references are returned separately.
fn client_references_by_server_component(
    app_client_references: &ClientReferenceGraphResult,
) -> (
    FxIndexMap<ResolvedVc<NextServerComponentModule>, Vec<ClientReference>>,
    Vec<ClientReference>,
) {
    let mut client_references_by_server_component: FxIndexMap<_, Vec<_>> = FxIndexMap::default();
    let mut framework_references = Vec::new();
    for &server_component in &app_client_references.server_component_entries {
        client_references_by_server_component
            .entry(server_component)
            .or_default();
    }
    for client_reference in &app_client_references.client_references {
        if let Some(server_component) = client_reference.server_component {
            client_references_by_server_component
                .entry(server_component)
                .or_default()
                .push(*client_reference);
        } else {
            framework_references.push(*client_reference);
        }
    }
    // Framework components need to go into first layout segment.
    if let Some((_, list)) = client_references_by_server_component.first_mut() {
        list.extend(std::mem::take(&mut framework_references));
    }
    (client_references_by_server_component, framework_references)
}

/// The module that is chunked on the client for a client reference.
async fn client_entry_module(ty: ClientReferenceType) -> Result<ResolvedVc<Box<dyn Module>>> {
    Ok(match ty {
        ClientReferenceType::EcmascriptClientReference(ecmascript_client_reference) => {
            ResolvedVc::upcast(ecmascript_client_reference.await?.client_module)
        }
        ClientReferenceType::CssClientReference(css_client_reference) => {
            ResolvedVc::upcast(css_client_reference)
        }
    })
}

#[turbo_tasks::value]
pub struct ClientReferencesChunks {
    pub client_component_client_chunks:
        OrderedAutoMap<ClientReferenceType, ResolvedVc<ChunkGroupResult>>,
    pub client_component_ssr_chunks:
        OrderedAutoMap<ClientReferenceType, ResolvedVc<OutputAssetsWithReferenced>>,
    pub layout_segment_client_chunks: OrderedAutoMap<
        ResolvedVc<NextServerComponentModule>,
        ResolvedVc<OutputAssetsWithReferenced>,
    >,
}

/// Computes all client references chunks.
///
/// This returns a map from client reference type to the chunks that the reference
/// type needs to load.
#[turbo_tasks::function]
pub async fn get_app_client_references_chunks(
    app_client_references: Vc<ClientReferenceGraphResult>,
    module_graph: Vc<ModuleGraph>,
    client_chunking_context: Vc<Box<dyn ChunkingContext>>,
    client_availability_info: AvailabilityInfo,
    ssr_chunking_context: Option<Vc<Box<dyn ChunkingContext>>>,
    // The entry module of a Route Handler endpoint. Route Handlers have no layout segments, so
    // their client references are only chunked when this is set.
    route_entry: Option<Vc<Box<dyn Module>>>,
) -> Result<Vc<ClientReferencesChunks>> {
    async move {
        // TODO Reconsider this. Maybe it need to be true in production.
        let separate_chunk_group_per_client_reference = false;
        let app_client_references = app_client_references.await?;
        if separate_chunk_group_per_client_reference {
            todo!();
            // let app_client_references_chunks: Vec<(_, (_, Option<_>))> = app_client_references
            //     .client_references
            //     .iter()
            //     .map(|client_reference| async move {
            //         Ok((
            //             client_reference.ty,
            //             match client_reference.ty {
            //                 ClientReferenceType::EcmascriptClientReference(
            //                     ecmascript_client_reference,
            //                 ) => {
            //                     let ecmascript_client_reference_ref =
            //                         ecmascript_client_reference.await?;

            //                     let client_chunk_group = client_chunking_context
            //                         .root_chunk_group(
            //                             module_graph,
            //                             *ResolvedVc::upcast(
            //                                 ecmascript_client_reference_ref.client_module,
            //                             ),
            //                         )
            //                         .await?;

            //                     (
            //                         (
            //                             client_chunk_group.assets,
            //                             client_chunk_group.availability_info,
            //                         ),
            //                         if let Some(ssr_chunking_context) = ssr_chunking_context {
            //                             let ssr_chunk_group = ssr_chunking_context
            //                                 .root_chunk_group(
            //                                     *ResolvedVc::upcast(
            //                                         ecmascript_client_reference_ref.ssr_module,
            //                                     ),
            //                                     module_graph,
            //                                 )
            //                                 .await?;

            //                             Some((
            //                                 ssr_chunk_group.assets,
            //                                 ssr_chunk_group.availability_info,
            //                             ))
            //                         } else {
            //                             None
            //                         },
            //                     )
            //                 }
            //                 ClientReferenceType::CssClientReference(css_client_reference) => {
            //                     let client_chunk_group = client_chunking_context
            //                         .root_chunk_group(
            //                             *ResolvedVc::upcast(css_client_reference),
            //                             module_graph,
            //                         )
            //                         .await?;

            //                     (
            //                         (
            //                             client_chunk_group.assets,
            //                             client_chunk_group.availability_info,
            //                         ),
            //                         None,
            //                     )
            //                 }
            //             },
            //         ))
            //     })
            //     .try_join()
            //     .await?;

            // Ok(ClientReferencesChunks {
            //     client_component_client_chunks: app_client_references_chunks
            //         .iter()
            //         .map(|&(client_reference_ty, (client_chunks, _))| {
            //             (client_reference_ty, client_chunks)
            //         })
            //         .collect(),
            //     client_component_ssr_chunks: app_client_references_chunks
            //         .iter()
            //         .flat_map(|&(client_reference_ty, (_, ssr_chunks))| {
            //             ssr_chunks.map(|ssr_chunks| (client_reference_ty, ssr_chunks))
            //         })
            //         .collect(),
            //     layout_segment_client_chunks: OrderedAutoMap::default(),
            // }
            // .cell())
        } else {
            let (client_references_by_server_component, references_without_server_component) =
                client_references_by_server_component(&app_client_references);

            let chunk_group_info = module_graph.chunk_group_info();

            let mut current_client_chunk_group = ChunkGroupResult {
                assets: ResolvedVc::cell(vec![]),
                referenced_assets: ResolvedVc::cell(vec![]),
                references: ResolvedVc::cell(vec![]),
                availability_info: client_availability_info,
                chunk_group_bootstrap_params: None,
                async_loader_availability: vec![],
            }
            .resolved_cell();
            let mut current_ssr_chunk_group = ChunkGroupResult::empty_resolved();

            let mut layout_segment_client_chunks = OrderedAutoMap::default();
            let mut client_component_ssr_chunks = OrderedAutoMap::default();
            let mut client_component_client_chunks = OrderedAutoMap::default();

            for (server_component, client_references) in
                client_references_by_server_component.into_iter()
            {
                let base_ident = server_component.ident().owned().await?;

                let server_path = server_component.server_path().owned().await?;
                let is_layout = server_path.file_stem() == Some("layout");
                let server_component_path = server_path.to_string_ref().await?;

                let ssr_modules = client_references
                    .iter()
                    .map(async |client_reference| {
                        let parent_module = client_reference.parent_module;
                        Ok(match client_reference.ty {
                            ClientReferenceType::EcmascriptClientReference(
                                ecmascript_client_reference,
                            ) => {
                                let ecmascript_client_reference_ref =
                                    ecmascript_client_reference.await?;

                                Some(ClientReferenceWithContext {
                                    entry_module: ResolvedVc::upcast(
                                        ecmascript_client_reference_ref.ssr_module,
                                    ),
                                    source_module: parent_module,
                                    server_component: client_reference
                                        .server_component
                                        .map(ResolvedVc::upcast),
                                })
                            }
                            _ => None,
                        })
                    })
                    .try_flat_join()
                    .await?;

                let ssr_chunk_group = if !ssr_modules.is_empty()
                    && let Some(ssr_chunking_context) = ssr_chunking_context
                {
                    async {
                        let groups = derived_isolated_merged_groups(
                            chunk_group_info,
                            &ssr_modules,
                            &SSR_MERGE_TAG,
                        )
                        .await?;
                        // All groups of the segment are chunked together, by a single task.
                        anyhow::Ok(if groups.is_empty() {
                            None
                        } else {
                            Some(
                                ssr_chunking_context
                                    .chunk_group(
                                        base_ident
                                            .clone()
                                            .with_modifier(rcstr!("ssr modules"))
                                            .into_vc(),
                                        groups,
                                        module_graph,
                                        current_ssr_chunk_group.await?.availability_info,
                                    )
                                    .to_resolved()
                                    .await?,
                            )
                        })
                    }
                    .instrument(tracing::info_span!(
                        "server side rendering",
                        layout_segment = display(&server_component_path),
                    ))
                    .await?
                } else {
                    None
                };

                let client_modules = client_references
                    .iter()
                    .map(async |client_reference| {
                        let parent_module = client_reference.parent_module;
                        Ok(ClientReferenceWithContext {
                            entry_module: client_entry_module(client_reference.ty).await?,
                            source_module: parent_module,
                            server_component: client_reference
                                .server_component
                                .map(ResolvedVc::upcast),
                        })
                    })
                    .try_join()
                    .await?;
                let client_chunk_group = if !client_modules.is_empty() {
                    async {
                        let groups = derived_isolated_merged_groups(
                            chunk_group_info,
                            &client_modules,
                            &CLIENT_MERGE_TAG,
                        )
                        .await?;
                        // All groups of the segment are chunked together, by a single task.
                        anyhow::Ok(if groups.is_empty() {
                            None
                        } else {
                            Some(
                                client_chunking_context
                                    .chunk_group(
                                        base_ident
                                            .clone()
                                            .with_modifier(rcstr!("client modules"))
                                            .into_vc(),
                                        groups,
                                        module_graph,
                                        current_client_chunk_group.await?.availability_info,
                                    )
                                    .to_resolved()
                                    .await?,
                            )
                        })
                    }
                    .instrument(tracing::info_span!(
                        "client side rendering",
                        layout_segment = display(&server_component_path),
                    ))
                    .await?
                } else {
                    None
                };

                if let Some(client_chunk_group) = client_chunk_group {
                    let client_chunk_group = current_client_chunk_group
                        .concatenate(*client_chunk_group)
                        .to_resolved()
                        .await?;

                    if is_layout {
                        current_client_chunk_group = client_chunk_group;
                    }

                    let assets = client_chunk_group
                        .output_assets_with_referenced()
                        .to_resolved()
                        .await?;
                    layout_segment_client_chunks.insert(server_component, assets);

                    for client_reference in &client_references {
                        if let ClientReferenceType::EcmascriptClientReference(_) =
                            client_reference.ty
                        {
                            client_component_client_chunks
                                .insert(client_reference.ty, client_chunk_group);
                        }
                    }
                }

                if let Some(ssr_chunk_group) = ssr_chunk_group {
                    let ssr_chunk_group = current_ssr_chunk_group
                        .concatenate(*ssr_chunk_group)
                        .to_resolved()
                        .await?;

                    if is_layout {
                        current_ssr_chunk_group = ssr_chunk_group;
                    }

                    let assets = ssr_chunk_group
                        .output_assets_with_referenced()
                        .to_resolved()
                        .await?;
                    for client_reference in &client_references {
                        if let ClientReferenceType::EcmascriptClientReference(_) =
                            client_reference.ty
                        {
                            client_component_ssr_chunks.insert(client_reference.ty, assets);
                        }
                    }
                }
            }

            // Route Handlers have no layout segment, so their client references get chunk groups
            // of their own, narrowed to the route entry the way layout segments are narrowed to
            // their server component. CSS references are skipped: the client reference manifest
            // only lists script chunks for client modules.
            if let Some(route_entry) = route_entry {
                let route_references = references_without_server_component
                    .iter()
                    .filter_map(|client_reference| match client_reference.ty {
                        ClientReferenceType::EcmascriptClientReference(reference) => Some((
                            client_reference.ty,
                            client_reference.parent_module,
                            reference,
                        )),
                        ClientReferenceType::CssClientReference(_) => None,
                    })
                    .collect::<Vec<_>>();
                if !route_references.is_empty() {
                    async {
                        let route_entry = route_entry.to_resolved().await?;
                        let base_ident = route_entry.ident().owned().await?;

                        let mut client_modules = Vec::with_capacity(route_references.len());
                        let mut ssr_modules = Vec::with_capacity(route_references.len());
                        for &(_, parent_module, reference) in &route_references {
                            let reference = reference.await?;
                            client_modules.push(ClientReferenceWithContext {
                                entry_module: ResolvedVc::upcast(reference.client_module),
                                source_module: parent_module,
                                server_component: Some(route_entry),
                            });
                            ssr_modules.push(ClientReferenceWithContext {
                                entry_module: ResolvedVc::upcast(reference.ssr_module),
                                source_module: parent_module,
                                server_component: Some(route_entry),
                            });
                        }

                        let client_chunk_group = client_chunking_context
                            .chunk_group(
                                base_ident
                                    .clone()
                                    .with_modifier(rcstr!("route client modules"))
                                    .into_vc(),
                                derived_isolated_merged_groups(
                                    chunk_group_info,
                                    &client_modules,
                                    &CLIENT_MERGE_TAG,
                                )
                                .await?,
                                module_graph,
                                client_availability_info,
                            )
                            .to_resolved()
                            .await?;

                        let ssr_assets = if let Some(ssr_chunking_context) = ssr_chunking_context {
                            Some(
                                ssr_chunking_context
                                    .chunk_group(
                                        base_ident
                                            .with_modifier(rcstr!("route ssr modules"))
                                            .into_vc(),
                                        derived_isolated_merged_groups(
                                            chunk_group_info,
                                            &ssr_modules,
                                            &SSR_MERGE_TAG,
                                        )
                                        .await?,
                                        module_graph,
                                        current_ssr_chunk_group.await?.availability_info,
                                    )
                                    .output_assets_with_referenced()
                                    .to_resolved()
                                    .await?,
                            )
                        } else {
                            None
                        };

                        for &(ty, _, _) in &route_references {
                            client_component_client_chunks.insert(ty, client_chunk_group);
                            if let Some(ssr_assets) = ssr_assets {
                                client_component_ssr_chunks.insert(ty, ssr_assets);
                            }
                        }
                        anyhow::Ok(())
                    }
                    .instrument(tracing::info_span!("route client references"))
                    .await?;
                }
            }

            Ok(ClientReferencesChunks {
                client_component_client_chunks,
                client_component_ssr_chunks,
                layout_segment_client_chunks,
            }
            .cell())
        }
    }
    .instrument(tracing::info_span!("process client references"))
    .await
}

/// Computes the RSC chunks of the client reference proxy modules of a route.
///
/// The proxies of the ecmascript client references that are not already available in the RSC entry
/// chunk group (per `rsc_entry_availability_info`, e.g. those behind a dynamic `import()` or
/// `next/dynamic`) are chunked together as a single chunk group (using the graph-derived isolated
/// merged chunk groups tagged `RSC_MERGE_TAG`), seeded with the availability info of the RSC entry
/// chunk group.
///
/// Available proxies are skipped before deriving the groups, not only during chunking: a proxy
/// that is shared by many pages (e.g. a framework client component) has an RSC merged group per
/// page, and deriving its groups would chunk the groups of every page for each page.
///
/// A consumer that decodes a Flight payload in a server context (with `rscModuleMapping` as the
/// server consumer manifest), without having rendered the server components that loaded the
/// proxies (e.g. the dev validation worker, or a `use cache` hit in a process that never ran the
/// dynamic import that loads a proxy), loads these chunks to be able to require any proxy.
///
/// Requires the client reference modules to be created with `rsc_chunk_group: true`.
#[turbo_tasks::function]
pub async fn get_app_client_references_rsc_chunks(
    ident: Vc<AssetIdent>,
    app_client_references: Vc<ClientReferenceGraphResult>,
    module_graph: ResolvedVc<ModuleGraph>,
    rsc_chunking_context: Vc<Box<dyn ChunkingContext>>,
    rsc_entry_availability_info: AvailabilityInfo,
) -> Result<Vc<OutputAssetsWithReferenced>> {
    async move {
        let app_client_references = app_client_references.await?;
        let proxy_modules = app_client_references
            .client_references
            .iter()
            .map(async |client_reference| {
                Ok(match client_reference.ty {
                    ClientReferenceType::EcmascriptClientReference(ecmascript_client_reference) => {
                        let is_available = rsc_entry_availability_info
                            .is_available(
                                module_graph,
                                ChunkableModuleOrBatch::Module(ResolvedVc::upcast(
                                    ecmascript_client_reference,
                                )),
                            )
                            .await?;
                        (!is_available).then(|| ClientReferenceWithContext {
                            entry_module: ResolvedVc::upcast(ecmascript_client_reference),
                            source_module: client_reference.parent_module,
                            server_component: client_reference
                                .server_component
                                .map(ResolvedVc::upcast),
                        })
                    }
                    ClientReferenceType::CssClientReference(_) => None,
                })
            })
            .try_flat_join()
            .await?;
        if proxy_modules.is_empty() {
            return Ok(OutputAssetsWithReferenced::from_assets(
                OutputAssets::empty(),
            ));
        }
        let groups = derived_isolated_merged_groups(
            module_graph.chunk_group_info(),
            &proxy_modules,
            &RSC_MERGE_TAG,
        )
        .await?;
        if groups.is_empty() {
            return Ok(OutputAssetsWithReferenced::from_assets(
                OutputAssets::empty(),
            ));
        }
        let chunk_group = rsc_chunking_context.chunk_group(
            ident
                .owned()
                .await?
                .with_modifier(rcstr!("client reference proxies"))
                .into_vc(),
            groups,
            *module_graph,
            rsc_entry_availability_info,
        );
        Ok(chunk_group.output_assets_with_referenced())
    }
    .instrument(tracing::info_span!("process client reference proxies"))
    .await
}

/// Flattens all client-side output assets from `client_references_chunks` so the
/// page's HMR chunk list can subscribe to updates for chunks built outside the
/// entry's own module graph (each layout segment's isolated merged client
/// reference groups are chunked separately from the entry).
#[turbo_tasks::function]
pub async fn get_client_references_chunks_for_hmr(
    client_references_chunks: Vc<ClientReferencesChunks>,
) -> Result<Vc<OutputAssets>> {
    let client_references_chunks_ref = client_references_chunks.await?;
    let mut extras: FxIndexSet<ResolvedVc<Box<dyn OutputAsset>>> = client_references_chunks_ref
        .layout_segment_client_chunks
        .values()
        .map(async |&assets| {
            let primary = assets.primary_assets().await?;
            Ok(primary.iter().copied().collect::<Vec<_>>())
        })
        .try_flat_join()
        .await?
        .into_iter()
        .collect();
    for &chunk_group in client_references_chunks_ref
        .client_component_client_chunks
        .values()
    {
        // Use all_assets() (not primary_assets()) to also follow async loader references
        // transitively. This ensures that dynamic imports within 'use client' pages are
        // covered by the page's HMR subscription, not just the page module itself.
        extras.extend(chunk_group.all_assets().await?.iter().copied());
    }
    // The manifest chunk of a lazily compiled import is only loaded once the import is activated,
    // which changes it, and the import's own chunk list covers its chunks from then on. Listing it
    // here would send an update to every page with the import when it is activated.
    let extras = extras
        .into_iter()
        .map(async |asset| {
            Ok(activation_key_from_chunk_path(&asset.path().await?.path)
                .is_none()
                .then_some(asset))
        })
        .try_flat_join()
        .await?;
    // client_component_ssr_chunks are intentionally excluded: they run on the server
    // (Node.js/Edge), not in the browser, so they don't belong in the client HMR chunk list.
    Ok(Vc::cell(extras.into_iter().collect()))
}

#[cfg(test)]
mod tests {
    use turbo_tasks::FxIndexSet;
    use turbopack_core::module_graph::chunk_group_info::ChunkGroupKind;

    use crate::{
        next_app::app_client_references_chunks::is_isolated_merged_group_for_parent,
        next_client_reference::{CLIENT_MERGE_TAG, SSR_MERGE_TAG},
    };

    #[test]
    fn isolated_merged_groups_must_match_parent_and_tag() {
        let group = ChunkGroupKind::IsolatedMerged {
            parent: 7,
            merge_tag: CLIENT_MERGE_TAG.clone(),
        };

        assert!(is_isolated_merged_group_for_parent(
            &group,
            &FxIndexSet::from_iter([7]),
            &CLIENT_MERGE_TAG,
        ));
        assert!(!is_isolated_merged_group_for_parent(
            &group,
            &FxIndexSet::from_iter([8]),
            &CLIENT_MERGE_TAG,
        ));
        assert!(!is_isolated_merged_group_for_parent(
            &group,
            &FxIndexSet::from_iter([7]),
            &SSR_MERGE_TAG,
        ));
    }
}
