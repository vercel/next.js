use anyhow::{Result, bail};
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
        chunk_group_info::{ChunkGroupId, ChunkGroupInfo, ChunkGroupKey},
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
    key: &ChunkGroupKey,
    parents: &FxIndexSet<ChunkGroupId>,
    merge_tag: &RcStr,
) -> bool {
    matches!(
        key,
        ChunkGroupKey::IsolatedMerged {
            parent,
            merge_tag: group_merge_tag,
        } if group_merge_tag == merge_tag && parents.contains(parent)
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
        // The group of the server component, when the reference is imported from it directly.
        let mut direct_parent = None;
        let parents = if let Some(server_component) = server_component {
            let groups = chunk_group_info
                .get_chunk_groups_for_module(*server_component)
                .await?;
            let [group] = &groups[..] else {
                bail!(
                    "expected exactly one chunk group for server component {}, found {}",
                    server_component.ident().to_string().await?,
                    groups.len(),
                );
            };
            let server_component_group = *group;
            let mut parents = FxIndexSet::default();
            if source_groups.contains(&server_component_group) {
                parents.insert(server_component_group);
                direct_parent = Some(server_component_group);
            }
            // A reference may be imported both directly and through async chunks inside its server
            // component.
            // Follow async importer ancestry, not every group containing the shared proxy:
            // unrelated pages' merged groups can also contain other client entries.
            for &group in source_groups.iter() {
                if let ChunkGroupKey::Async(module) = &*group.key().await?
                    && chunk_group_info
                        .get_async_loader_ancestor_chunk_groups(**module)
                        .await?
                        .contains(&server_component_group)
                {
                    parents.insert(group);
                }
            }
            parents
        } else {
            // These are the framework-level references, fall back to the source module's groups.
            source_groups.iter().copied().collect()
        };
        if parents.is_empty() {
            let error = anyhow::anyhow!("source chunk groups have no eligible parent");
            // ast-grep-ignore: no-context-format
            return Err(error.context(format!(
                "could not select graph-derived isolated merged groups for {}",
                entry_module.ident().to_string().await?,
            )));
        }

        let mut matched = Vec::new();
        for &group in chunk_group_info
            .get_chunk_groups_for_module(*entry_module)
            .await?
            .iter()
        {
            let key = group.key().await?;
            if is_isolated_merged_group_for_parent(&key, &parents, merge_tag) {
                matched.push((group, ChunkGroupKey::clone(&key)));
            }
        }
        if matched.is_empty() {
            bail!(
                "could not find a graph-derived isolated merged group for {}",
                entry_module.ident().to_string().await?,
            );
        }
        for (group, key) in order_matched_groups(matched, direct_parent).await? {
            groups.entry(group).or_insert(key);
        }
    }

    Ok(groups.into_values().collect())
}

/// Orders the isolated merged groups that one client reference matched. A reference matches
/// several when it is imported both directly from its server component and through async imports.
///
/// The groups are chunked together in this order, so it decides the order of their CSS. It must
/// not depend on the [`ChunkGroupId`] order of the chunk group sets, which is only meaningful
/// within one cache: the group of `direct_parent` comes first, then the others by the ident of
/// their key, which is the same in every cache.
async fn order_matched_groups(
    matched: Vec<(ChunkGroupId, ChunkGroupKey)>,
    direct_parent: Option<ChunkGroupId>,
) -> Result<Vec<(ChunkGroupId, ChunkGroupKey)>> {
    if matched.len() < 2 {
        return Ok(matched);
    }
    let mut keyed = matched
        .into_iter()
        .map(async |(group, key)| {
            let is_direct = direct_parent.is_some() && key.merged_parent() == direct_parent;
            let ident = key.ident_str().await?;
            Ok((!is_direct, ident, group, key))
        })
        .try_join()
        .await?;
    keyed.sort_unstable_by(|(a_indirect, a_ident, ..), (b_indirect, b_ident, ..)| {
        (a_indirect, a_ident).cmp(&(b_indirect, b_ident))
    });
    Ok(keyed
        .into_iter()
        .map(|(_, _, group, key)| (group, key))
        .collect())
}

fn client_references_by_server_component(
    app_client_references: &ClientReferenceGraphResult,
) -> FxIndexMap<ResolvedVc<NextServerComponentModule>, Vec<ClientReference>> {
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
        list.extend(framework_references);
    }
    client_references_by_server_component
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
            let client_references_by_server_component =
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
                            entry_module: match client_reference.ty {
                                ClientReferenceType::EcmascriptClientReference(
                                    ecmascript_client_reference,
                                ) => ResolvedVc::upcast(
                                    ecmascript_client_reference.await?.client_module,
                                ),
                                ClientReferenceType::CssClientReference(css_client_reference) => {
                                    ResolvedVc::upcast(css_client_reference)
                                }
                            },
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
    use anyhow::Result;
    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::{Completion, FxIndexSet, TryJoinIterExt, Vc};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbopack_core::module_graph::chunk_group_info::{
        ChunkGroupId, ChunkGroupKey, sort_chunk_group_ids,
    };

    use crate::{
        next_app::app_client_references_chunks::{
            is_isolated_merged_group_for_parent, order_matched_groups,
        },
        next_client_reference::{CLIENT_MERGE_TAG, SSR_MERGE_TAG},
    };

    #[turbo_tasks::function(operation, root)]
    async fn isolated_merged_groups_must_match_parent_and_tag_operation() -> Result<Vc<Completion>>
    {
        let parent = ChunkGroupId::new(ChunkGroupKey::Entry(vec![])).await?;
        let other = ChunkGroupId::new(ChunkGroupKey::SharedMultiple(vec![])).await?;
        let group = ChunkGroupKey::IsolatedMerged {
            parent,
            merge_tag: CLIENT_MERGE_TAG.clone(),
        };

        assert!(is_isolated_merged_group_for_parent(
            &group,
            &FxIndexSet::from_iter([parent]),
            &CLIENT_MERGE_TAG,
        ));
        assert!(!is_isolated_merged_group_for_parent(
            &group,
            &FxIndexSet::from_iter([other]),
            &CLIENT_MERGE_TAG,
        ));
        assert!(!is_isolated_merged_group_for_parent(
            &group,
            &FxIndexSet::from_iter([parent]),
            &SSR_MERGE_TAG,
        ));
        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn isolated_merged_groups_must_match_parent_and_tag() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            isolated_merged_groups_must_match_parent_and_tag_operation()
                .read_strongly_consistent()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
    }

    #[turbo_tasks::value(transparent)]
    struct MatchedGroupOrder((Vec<RcStr>, Vec<RcStr>));

    /// Interns the parents of three isolated merged groups, in reverse when `reverse` is set, so
    /// their [`ChunkGroupId`]s are ordered differently. Returns the idents of the groups in id
    /// order (the order of a chunk group set) and in the order of [`order_matched_groups`].
    #[turbo_tasks::function(operation, root)]
    async fn matched_group_order_operation(reverse: bool) -> Result<Vc<MatchedGroupOrder>> {
        let parent_keys = [
            ChunkGroupKey::Entry(vec![]),
            ChunkGroupKey::SharedMultiple(vec![]),
            ChunkGroupKey::IsolatedMerged {
                parent: ChunkGroupId::new(ChunkGroupKey::Entry(vec![])).await?,
                merge_tag: rcstr!("other"),
            },
        ];
        let mut merged = Vec::new();
        let order: Vec<usize> = if reverse {
            vec![2, 1, 0]
        } else {
            vec![0, 1, 2]
        };
        for i in order {
            let parent = ChunkGroupId::new(parent_keys[i].clone()).await?;
            let key = ChunkGroupKey::IsolatedMerged {
                parent,
                merge_tag: CLIENT_MERGE_TAG.clone(),
            };
            merged.push((ChunkGroupId::new(key.clone()).await?, key));
        }
        let mut ids = merged.iter().map(|(id, _)| *id).collect::<Vec<_>>();
        sort_chunk_group_ids(&mut ids);
        let in_id_order = ids
            .iter()
            .map(|id| merged.iter().find(|(m, _)| m == id).unwrap().clone())
            .collect::<Vec<_>>();

        let idents = async |groups: &[(ChunkGroupId, ChunkGroupKey)]| {
            groups
                .iter()
                .map(async |(_, key)| Ok(RcStr::from(key.ident_str().await?)))
                .try_join()
                .await
        };
        let id_order = idents(&in_id_order).await?;
        let direct_parent = ChunkGroupId::new(parent_keys[1].clone()).await?;
        let ordered = order_matched_groups(in_id_order, Some(direct_parent)).await?;
        Ok(Vc::cell((id_order, idents(&ordered).await?)))
    }

    async fn matched_group_order(reverse: bool) -> (Vec<RcStr>, Vec<RcStr>) {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let order = matched_group_order_operation(reverse)
                .read_strongly_consistent()
                .await?;
            Ok((*order).clone())
        })
        .await
        .unwrap()
    }

    /// The order of the isolated merged groups of a client reference decides the order of their
    /// CSS, so it must not depend on the order chunk group ids were allocated in, which differs
    /// between caches.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn matched_isolated_merged_groups_order_is_cache_independent() {
        let (forward_id_order, forward) = matched_group_order(false).await;
        let (reverse_id_order, reverse) = matched_group_order(true).await;
        assert_ne!(forward_id_order, reverse_id_order);
        assert_eq!(forward, reverse);
        // The group of the direct parent comes first.
        assert!(forward[0].contains("SharedMultiple"), "{forward:?}");
    }
}
