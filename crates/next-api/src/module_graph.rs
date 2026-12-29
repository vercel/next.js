use std::{borrow::Cow, collections::hash_map::Entry};

use anyhow::{Context, Ok, Result};
use async_trait::async_trait;
use bincode::{Decode, Encode};
use either::Either;
use futures::join;
use next_core::{
    FEDERATION_SSR_STUB_MODIFIER,
    next_client_reference::{
        ClientReference, ClientReferenceGraphResult, ClientReferenceType, ServerEntries,
        find_server_entries,
    },
    next_dynamic::NextDynamicEntryModule,
    next_manifests::ActionLayer,
    next_server_utility::server_utility_module::NextServerUtilityModule,
};
use rustc_hash::FxHashMap;
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    CollectiblesSource, FxIndexSet, NonLocalValue, OperationVc, OrderedAutoMap, ResolvedVc,
    TryFlatJoinIterExt, TryJoinIterExt, Vc, debug::ValueDebugFormat,
};
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    chunk::ChunkingType,
    context::AssetContext,
    issue::{Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    module::Module,
    module_graph::{GraphTraversalAction, ModuleGraph, ModuleGraphLayer},
};
use turbopack_css::{CssModule, EcmascriptCssModule};

use crate::{
    client_references::{ClientManifestEntryType, ClientReferenceData, map_client_references},
    dynamic_imports::{DynamicImportEntries, DynamicImportEntriesMapType, map_next_dynamic},
    server_actions::{
        ActionMeta, AllActions, AllModuleActions, map_server_actions, to_rsc_context,
    },
};

#[turbo_tasks::value]
pub struct NextDynamicGraph {
    graph: ResolvedVc<ModuleGraphLayer>,
    is_single_page: bool,

    /// list of NextDynamicEntryModules
    data: ResolvedVc<DynamicImportEntries>,
}

#[turbo_tasks::value]
pub struct NextDynamicGraphs(Vec<ResolvedVc<NextDynamicGraph>>);

#[turbo_tasks::value_impl]
impl NextDynamicGraphs {
    #[turbo_tasks::function(operation, root)]
    async fn new_operation(
        graphs: ResolvedVc<ModuleGraph>,
        is_single_page: bool,
    ) -> Result<Vc<Self>> {
        let graphs_ref = &graphs.iter_graphs().await?;
        let next_dynamic = async {
            graphs_ref
                .iter()
                .map(|graph| {
                    NextDynamicGraph::new_with_entries(graph.connect(), is_single_page)
                        .to_resolved()
                })
                .try_join()
                .await
        }
        .instrument(tracing::info_span!("generating next/dynamic graphs"))
        .await?;
        Ok(Self(next_dynamic).cell())
    }

    #[turbo_tasks::function(root)]
    pub async fn new(graphs: ResolvedVc<ModuleGraph>, is_single_page: bool) -> Result<Vc<Self>> {
        // TODO get rid of this function once everything inside of
        // `get_global_information_for_endpoint_inner` calls `take_collectibles()` when needed
        let result_op = Self::new_operation(graphs, is_single_page);
        let result_vc = if !is_single_page {
            let result_vc = result_op.resolve().strongly_consistent().await?;
            result_op.drop_collectibles::<Box<dyn Issue>>();
            *result_vc
        } else {
            result_op.connect()
        };
        Ok(result_vc)
    }

    /// Returns the next/dynamic-ally imported (client) modules (from RSC and SSR modules) for the
    /// given endpoint.
    #[turbo_tasks::function]
    pub async fn get_next_dynamic_imports_for_endpoint(
        &self,
        entry: Vc<Box<dyn Module>>,
    ) -> Result<Vc<DynamicImportEntriesWithImporter>> {
        let span = tracing::info_span!("collect all next/dynamic imports for endpoint");
        async move {
            if let [graph] = &self.0[..] {
                // Just a single graph, no need to merge results
                Ok(graph.get_next_dynamic_imports_for_endpoint(entry))
            } else {
                let results = self
                    .0
                    .iter()
                    .map(|graph| graph.get_next_dynamic_imports_for_endpoint(entry))
                    .try_join()
                    .await?;

                // Concatenate the results, offsetting the indices into `async_modules`.
                let mut merged = DynamicImportEntriesWithImporter::default();
                for result in results {
                    let offset = u32::try_from(merged.async_modules.len())?;
                    let offset_index = |index: Option<u32>| -> Result<Option<u32>> {
                        index
                            .map(|index| {
                                index
                                    .checked_add(offset)
                                    .context("Too many plain import()s on next/dynamic paths")
                            })
                            .transpose()
                    };
                    for node in &result.async_modules {
                        merged.async_modules.push(AsyncModuleNode {
                            module: node.module,
                            parent: offset_index(node.parent)?,
                        });
                    }
                    for import in &result.entries {
                        merged.entries.push(DynamicImportEntryWithImporter {
                            dynamic_entry: import.dynamic_entry,
                            parent_client_reference: import.parent_client_reference,
                            async_module: offset_index(import.async_module)?,
                        });
                    }
                }
                Ok(merged.cell())
            }
        }
        .instrument(span)
        .await
    }
}

/// A `next/dynamic` import, with where its async loader is chunked.
#[derive(Clone, PartialEq, Eq, Debug, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub struct DynamicImportEntryWithImporter {
    pub dynamic_entry: ResolvedVc<NextDynamicEntryModule>,
    /// The client reference containing the import, if any (App Router).
    pub parent_client_reference: Option<ClientReferenceType>,
    /// The innermost plain `import()` on the path from the parent (the client reference or the
    /// entry) to the import, as an index into
    /// [`DynamicImportEntriesWithImporter::async_modules`], if any. The async loader of the import
    /// is created by the chunk group of the parent or of one of the plain `import()`s on the path.
    pub async_module: Option<u32>,
}

/// The target of a plain `import()` on the path from a client reference or the entry to
/// `next/dynamic` imports.
#[derive(Clone, PartialEq, Eq, Debug, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub struct AsyncModuleNode {
    pub module: ResolvedVc<Box<dyn Module>>,
    /// The plain `import()` enclosing this one, as an index into
    /// [`DynamicImportEntriesWithImporter::async_modules`] (always smaller than this node's), or
    /// `None` when this is the outermost one.
    pub parent: Option<u32>,
}

#[turbo_tasks::value(shared)]
#[derive(Default)]
pub struct DynamicImportEntriesWithImporter {
    pub entries: Vec<DynamicImportEntryWithImporter>,
    /// The plain `import()`s on the paths to the `next/dynamic` imports, as a tree: each node only
    /// refers to its parent, so a path is shared by all the imports beneath it.
    pub async_modules: Vec<AsyncModuleNode>,
}

#[turbo_tasks::value_impl]
impl NextDynamicGraph {
    #[turbo_tasks::function]
    pub async fn new_with_entries(
        graph: ResolvedVc<ModuleGraphLayer>,
        is_single_page: bool,
    ) -> Result<Vc<Self>> {
        let mapped = map_next_dynamic(*graph);

        Ok(NextDynamicGraph {
            is_single_page,
            graph,
            data: mapped.to_resolved().await?,
        }
        .cell())
    }

    #[turbo_tasks::function]
    pub async fn get_next_dynamic_imports_for_endpoint(
        &self,
        entry: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<DynamicImportEntriesWithImporter>> {
        let span = tracing::info_span!("collect next/dynamic imports for endpoint");
        async move {
            let data = &*self.data.await?;
            let graph = self.graph.await?;

            #[derive(Clone, Copy)]
            struct VisitState {
                client_reference: Option<ClientReferenceType>,
                /// The innermost plain `import()` on the path, as an index into `async_modules`.
                async_module: Option<u32>,
            }

            let entries = if !self.is_single_page {
                if !graph.graphs.first().unwrap().has_entry_module(entry) {
                    // the graph doesn't contain the entry, e.g. for the additional module graph
                    return Ok(DynamicImportEntriesWithImporter::default().cell());
                }
                Either::Left(std::iter::once(entry))
            } else {
                Either::Right(graph.graphs.first().unwrap().chunk_group_modules())
            };

            let mut result = vec![];
            let mut async_modules = vec![];

            // module -> the client reference entry (if any) and the innermost plain `import()`
            let mut state_map = FxHashMap::default();
            graph.traverse_edges_dfs(
                entries,
                &mut (),
                |parent_info, node, _| {
                    let module = node;
                    let Some((parent_node, ref_data)) = parent_info else {
                        state_map.insert(
                            module,
                            VisitState {
                                client_reference: None,
                                async_module: None,
                            },
                        );
                        return Ok(GraphTraversalAction::Continue);
                    };
                    let parent_module = parent_node;

                    let module_type = data.get(&module);
                    let parent_state = *state_map.get(&parent_module).unwrap();

                    if let Some(DynamicImportEntriesMapType::DynamicEntry(dynamic_entry)) =
                        module_type
                    {
                        result.push(DynamicImportEntryWithImporter {
                            dynamic_entry: *dynamic_entry,
                            parent_client_reference: parent_state.client_reference,
                            async_module: parent_state.async_module,
                        });
                    }

                    Ok(match module_type {
                        Some(DynamicImportEntriesMapType::ClientReference(client_reference)) => {
                            // The client reference has its own chunk group.
                            state_map.insert(
                                module,
                                VisitState {
                                    client_reference: Some(
                                        ClientReferenceType::EcmascriptClientReference(
                                            *client_reference,
                                        ),
                                    ),
                                    async_module: None,
                                },
                            );
                            GraphTraversalAction::Continue
                        }
                        // `next/dynamic` imports can contain more `next/dynamic` imports.
                        Some(DynamicImportEntriesMapType::DynamicEntry(_)) | None => {
                            // Keep the state of the first visit: the children are only traversed
                            // from there, and later visits (e.g. through a cycle) would otherwise
                            // add redundant nodes and change the state of pending children.
                            if let Entry::Vacant(entry) = state_map.entry(module) {
                                let mut state = parent_state;
                                if matches!(ref_data.chunking_type, ChunkingType::Async) {
                                    state.async_module = Some(u32::try_from(async_modules.len())?);
                                    async_modules.push(AsyncModuleNode {
                                        module,
                                        parent: parent_state.async_module,
                                    });
                                }
                                entry.insert(state);
                            }
                            GraphTraversalAction::Continue
                        }
                    })
                },
                |_, _, _| Ok(()),
                false,
                false,
            )?;
            Ok(DynamicImportEntriesWithImporter {
                entries: result,
                async_modules,
            }
            .cell())
        }
        .instrument(span)
        .await
    }
}

#[turbo_tasks::value]
pub struct ServerActionsGraph {
    graph: ResolvedVc<ModuleGraphLayer>,
    is_single_page: bool,

    /// (Layer, RSC or Browser module) -> list of actions
    data: ResolvedVc<AllModuleActions>,
}

#[turbo_tasks::value]
pub struct ServerActionsGraphs(Vec<ResolvedVc<ServerActionsGraph>>);

#[turbo_tasks::value_impl]
impl ServerActionsGraphs {
    #[turbo_tasks::function(operation, root)]
    async fn new_operation(
        graphs: ResolvedVc<ModuleGraph>,
        is_single_page: bool,
    ) -> Result<Vc<Self>> {
        let graphs_ref = &graphs.iter_graphs().await?;
        let server_actions = async {
            graphs_ref
                .iter()
                .map(|&graph| {
                    ServerActionsGraph::new_with_entries(graph, is_single_page).to_resolved()
                })
                .try_join()
                .await
        }
        .instrument(tracing::info_span!("generating server actions graphs"))
        .await?;
        Ok(Self(server_actions).cell())
    }

    #[turbo_tasks::function(root)]
    pub async fn new(graphs: ResolvedVc<ModuleGraph>, is_single_page: bool) -> Result<Vc<Self>> {
        // TODO get rid of this function once everything inside of
        // `get_global_information_for_endpoint_inner` calls `take_collectibles()` when needed
        let result_op = Self::new_operation(graphs, is_single_page);
        let result_vc = if !is_single_page {
            let result_vc = result_op.resolve().strongly_consistent().await?;
            result_op.drop_collectibles::<Box<dyn Issue>>();
            *result_vc
        } else {
            result_op.connect()
        };
        Ok(result_vc)
    }

    /// Returns the server actions for the given page.
    #[turbo_tasks::function]
    pub async fn get_server_actions_for_endpoint(
        &self,
        entry: Vc<Box<dyn Module>>,
        rsc_asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Result<Vc<AllActions>> {
        let span = tracing::info_span!("collect all server actions for endpoint");
        async move {
            if let [graph] = &self.0[..] {
                // Just a single graph, no need to merge results
                Ok(graph.get_server_actions_for_endpoint(entry, rsc_asset_context))
            } else {
                let result = self
                    .0
                    .iter()
                    .map(|graph| {
                        graph
                            .get_server_actions_for_endpoint(entry, rsc_asset_context)
                            .owned()
                    })
                    .try_flat_join()
                    .await?;

                Ok(Vc::cell(result))
            }
        }
        .instrument(span)
        .await
    }
}

#[turbo_tasks::value_impl]
impl ServerActionsGraph {
    #[turbo_tasks::function]
    pub async fn new_with_entries(
        graph: OperationVc<ModuleGraphLayer>,
        is_single_page: bool,
    ) -> Result<Vc<Self>> {
        let mapped = map_server_actions(graph);

        Ok(ServerActionsGraph {
            is_single_page,
            graph: graph.connect().to_resolved().await?,
            data: mapped.to_resolved().await?,
        }
        .cell())
    }

    #[turbo_tasks::function]
    pub async fn get_server_actions_for_endpoint(
        &self,
        entry: ResolvedVc<Box<dyn Module>>,
        rsc_asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Result<Vc<AllActions>> {
        let span = tracing::info_span!("collect server actions for endpoint");
        async move {
            let data = &*self.data.await?;
            let data = if self.is_single_page {
                // The graph contains the page (= `entry`) only, no need to filter.
                Cow::Borrowed(data)
            } else {
                // The graph contains the whole app, traverse and collect all reachable imports.
                let graph = self.graph.await?;

                if !graph.graphs.first().unwrap().has_entry_module(entry) {
                    // the graph doesn't contain the entry, e.g. for the additional module graph
                    return Ok(Vc::cell(Default::default()));
                }

                let mut result = OrderedAutoMap::default();
                graph.traverse_nodes_dfs(
                    vec![entry],
                    &mut result,
                    |node, result| {
                        if let Some(node_data) = data.get(&node) {
                            result.insert(node, *node_data);
                        }
                        Ok(GraphTraversalAction::Continue)
                    },
                    |_, _| Ok(()),
                )?;
                Cow::Owned(result)
            };

            let actions = data
                .iter()
                .map(async |(module, (layer, actions))| {
                    let actions = actions.await?;
                    actions
                        .actions
                        .iter()
                        .map(async |(hash, entry)| {
                            Ok((
                                hash.to_string(),
                                (
                                    *layer,
                                    ActionMeta {
                                        name: entry.name.clone(),
                                        source_path: actions.entry_path.clone(),
                                    },
                                    if *layer == ActionLayer::Rsc {
                                        *module
                                    } else {
                                        to_rsc_context(
                                            **module,
                                            &actions.entry_path,
                                            &actions.entry_query,
                                            rsc_asset_context,
                                        )
                                        .await?
                                    },
                                ),
                            ))
                        })
                        .try_join()
                        .await
                })
                .try_flat_join()
                .await?;
            Ok(Vc::cell(actions))
        }
        .instrument(span)
        .await
    }
}

#[turbo_tasks::value]
pub struct ClientReferencesGraph {
    is_single_page: bool,
    graph: ResolvedVc<ModuleGraphLayer>,

    /// List of client references (modules that entries into the client graph)
    data: ResolvedVc<ClientReferenceData>,
}

#[turbo_tasks::value]
pub struct ClientReferencesGraphs(Vec<ResolvedVc<ClientReferencesGraph>>);

#[turbo_tasks::value_impl]
impl ClientReferencesGraphs {
    #[turbo_tasks::function(operation, root)]
    async fn new_operation(
        graphs: ResolvedVc<ModuleGraph>,
        is_single_page: bool,
    ) -> Result<Vc<Self>> {
        let graphs_ref = graphs.iter_graphs().await?;
        let client_references = async {
            graphs_ref
                .iter()
                .map(|graph| {
                    ClientReferencesGraph::new_with_entries(graph.connect(), is_single_page)
                        .to_resolved()
                })
                .try_join()
                .await
        }
        .instrument(tracing::info_span!("generating client references graphs"))
        .await?;
        Ok(Self(client_references).cell())
    }

    #[turbo_tasks::function(root)]
    pub async fn new(graphs: ResolvedVc<ModuleGraph>, is_single_page: bool) -> Result<Vc<Self>> {
        // TODO get rid of this function once everything inside of
        // `get_global_information_for_endpoint_inner` calls `take_collectibles()` when needed
        let result_op = Self::new_operation(graphs, is_single_page);
        let result_vc = if !is_single_page {
            let result_vc = result_op.resolve().strongly_consistent().await?;
            result_op.drop_collectibles::<Box<dyn Issue>>();
            *result_vc
        } else {
            result_op.connect()
        };
        Ok(result_vc)
    }

    /// Returns the client references for the given page.
    #[turbo_tasks::function]
    pub async fn get_client_references_for_endpoint(
        &self,
        entry: Vc<Box<dyn Module>>,
        has_layout_segments: bool,
        include_traced: bool,
        include_binding_usage: bool,
    ) -> Result<Vc<ClientReferenceGraphResult>> {
        let span = tracing::info_span!("collect all client references for endpoint");
        async move {
            let result = if let [graph] = &self.0[..] {
                // Just a single graph, no need to merge results  This also naturally aggregates
                // server components and server utilities in the correct order
                graph.get_client_references_for_endpoint(entry)
            } else {
                let results = self
                    .0
                    .iter()
                    .map(|graph| graph.get_client_references_for_endpoint(entry))
                    .try_join();
                // Do this separately for now, because the aggregation of multiple graph traversals
                // messes up the order of the server_component_entries.
                let server_entries = async {
                    if has_layout_segments {
                        let server_entries =
                            find_server_entries(entry, include_traced, include_binding_usage)
                                .await?;
                        Ok(Some(server_entries))
                    } else {
                        Ok(None)
                    }
                };
                // Wait for both in parallel since `find_server_entries` tends to be slower than the
                // graph traversals
                let (results, server_entries) = join!(results, server_entries);

                let mut result = ClientReferenceGraphResult {
                    client_references: results?
                        .iter()
                        .flat_map(|r| r.client_references.iter().copied())
                        .collect(),
                    ..Default::default()
                };
                if let Some(ServerEntries {
                    server_utils,
                    server_component_entries,
                }) = server_entries?.as_deref()
                {
                    result.server_utils = server_utils.clone();
                    result.server_component_entries = server_component_entries.clone();
                }
                result.cell()
            };
            Ok(result)
        }
        .instrument(span)
        .await
    }
}

#[turbo_tasks::value_impl]
impl ClientReferencesGraph {
    #[turbo_tasks::function]
    pub async fn new_with_entries(
        graph: ResolvedVc<ModuleGraphLayer>,
        is_single_page: bool,
    ) -> Result<Vc<Self>> {
        let mapped = map_client_references(*graph);

        Ok(Self {
            is_single_page,
            graph,
            data: mapped.to_resolved().await?,
        }
        .cell())
    }

    #[turbo_tasks::function]
    async fn get_client_references_for_endpoint(
        &self,
        entry: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<ClientReferenceGraphResult>> {
        let span = tracing::info_span!("collect client references for endpoint");
        async move {
            let data = &*self.data.await?;
            let graph = self.graph.await?;

            let entries = if !self.is_single_page {
                if !graph.graphs.first().unwrap().has_entry_module(entry) {
                    // the graph doesn't contain the entry, e.g. for the additional module graph
                    return Ok(ClientReferenceGraphResult::default().cell());
                }
                Either::Left(std::iter::once(entry))
            } else {
                Either::Right(graph.graphs.first().unwrap().chunk_group_modules())
            };

            // Because we care about 'evaluation order' we need to collect client references in the
            // post_order callbacks which is the same as evaluation order
            let mut client_references = Vec::new();
            let mut server_utils = FxIndexSet::default();

            let mut server_components = FxIndexSet::default();

            // Perform a DFS traversal to find all server components included by this page.
            graph.traverse_nodes_dfs(
                entries,
                &mut (),
                |node, _| {
                    let module_type = data.get(&node);
                    Ok(match module_type {
                        Some(
                            ClientManifestEntryType::EcmascriptClientReference { .. }
                            | ClientManifestEntryType::CssClientReference { .. }
                            | ClientManifestEntryType::ServerComponent { .. },
                        ) => GraphTraversalAction::Skip,
                        None => GraphTraversalAction::Continue,
                    })
                },
                |node, _| {
                    if let Some(server_util_module) =
                        ResolvedVc::try_downcast_type::<NextServerUtilityModule>(node)
                    {
                        // Server utility used by the template, not a server component
                        server_utils.insert(server_util_module);
                        return Ok(());
                    }

                    let module_type = data.get(&node);

                    let ty = match module_type {
                        Some(ClientManifestEntryType::EcmascriptClientReference {
                            module,
                            ssr_module: _,
                        }) => ClientReferenceType::EcmascriptClientReference(*module),
                        Some(ClientManifestEntryType::CssClientReference(module)) => {
                            ClientReferenceType::CssClientReference(*module)
                        }
                        Some(ClientManifestEntryType::ServerComponent(sc)) => {
                            server_components.insert(*sc);
                            return Ok(());
                        }
                        None => {
                            return Ok(());
                        }
                    };

                    // Client reference used by the template, not a server component
                    client_references.push(ClientReference {
                        parent_module: node,
                        server_component: None,
                        ty,
                    });

                    Ok(())
                },
            )?;

            // Traverse each server component separately. Because not all server components are
            // necessarily rendered at the same time (not-found, or parallel routes), we need to
            // determine the order of client references individually for each server component.
            for sc in server_components.iter().copied() {
                graph.traverse_nodes_dfs(
                    std::iter::once(ResolvedVc::upcast(sc)),
                    &mut (),
                    |node, _| {
                        let module = node;
                        let module_type = data.get(&module);

                        Ok(match module_type {
                            Some(
                                ClientManifestEntryType::EcmascriptClientReference { .. }
                                | ClientManifestEntryType::CssClientReference { .. },
                            ) => GraphTraversalAction::Skip,
                            _ => GraphTraversalAction::Continue,
                        })
                    },
                    |node, _| {
                        let module = node;
                        if let Some(server_util_module) =
                            ResolvedVc::try_downcast_type::<NextServerUtilityModule>(module)
                        {
                            server_utils.insert(server_util_module);
                        }

                        let Some(module_type) = data.get(&module) else {
                            return Ok(());
                        };

                        let ty = match module_type {
                            ClientManifestEntryType::EcmascriptClientReference {
                                module,
                                ssr_module: _,
                            } => ClientReferenceType::EcmascriptClientReference(*module),
                            ClientManifestEntryType::CssClientReference(module) => {
                                ClientReferenceType::CssClientReference(*module)
                            }
                            ClientManifestEntryType::ServerComponent(_) => {
                                return Ok(());
                            }
                        };

                        client_references.push(ClientReference {
                            parent_module: module,
                            server_component: Some(sc),
                            ty,
                        });

                        Ok(())
                    },
                )?;
            }

            Ok(ClientReferenceGraphResult {
                client_references: client_references.into_iter().collect(),
                // The order of server_utils does not matter
                server_utils: server_utils.into_iter().collect(),
                server_component_entries: server_components.into_iter().collect(),
            }
            .cell())
        }
        .instrument(span)
        .await
    }
}

#[turbo_tasks::value(shared)]
struct CssGlobalImportIssue {
    pub parent_module: ResolvedVc<Box<dyn Module>>,
    pub module: ResolvedVc<Box<dyn Module>>,
}

impl CssGlobalImportIssue {
    fn new(
        parent_module: ResolvedVc<Box<dyn Module>>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Self {
        Self {
            parent_module,
            module,
        }
    }
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for CssGlobalImportIssue {
    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Global CSS cannot be imported from files other than your Custom <App>."
        )))
    }

    fn documentation_link(&self) -> RcStr {
        rcstr!("https://nextjs.org/docs/messages/css-global")
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let parent_ident = self.parent_module.ident().await?;
        let module_ident = self.module.ident().await?;
        let relative_import_location = parent_ident.path.parent();

        let import_path = match relative_import_location.get_relative_path_to(&module_ident.path) {
            Some(path) => path,
            None => module_ident.path.path.clone(),
        };
        let cleaned_import_path =
            if import_path.ends_with(".scss.css") || import_path.ends_with(".sass.css") {
                RcStr::from(import_path.trim_end_matches(".css"))
            } else {
                import_path
            };

        Ok(Some(StyledString::Stack(vec![
            StyledString::Text(rcstr!(
                "Due to the Global nature of stylesheets, and to avoid conflicts, Please move all \
                 first-party global CSS imports to pages/_app.js. Or convert the import to \
                 Component-Level CSS (CSS Modules)."
            )),
            StyledString::Line(vec![
                StyledString::Text(rcstr!("Location: ")),
                StyledString::Code(parent_ident.path.path.clone()),
            ]),
            StyledString::Line(vec![
                StyledString::Text(rcstr!("Import path: ")),
                StyledString::Code(cleaned_import_path),
            ]),
        ])))
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.parent_module.ident().await?.path.clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }

    // TODO(PACK-4879): compute the source information by following the module references
}

#[tracing::instrument(level = "info", name = "validate pages css imports", skip_all)]
#[turbo_tasks::function]
async fn validate_pages_css_imports_individual(
    graph: ResolvedVc<ModuleGraphLayer>,
    is_single_page: bool,
    entry: Vc<Box<dyn Module>>,
    app_module_path: FileSystemPath,
) -> Result<()> {
    let graph = graph.await?;
    let entry = entry.to_resolved().await?;

    let entries = if !is_single_page {
        if !graph.graphs.first().unwrap().has_entry_module(entry) {
            // the graph doesn't contain the entry, e.g. for the additional module graph
            return Ok(());
        }
        Either::Left(std::iter::once(entry))
    } else {
        Either::Right(graph.graphs.first().unwrap().chunk_group_modules())
    };

    let mut candidates = vec![];

    graph.traverse_edges_dfs(
        entries,
        &mut (),
        |parent_info, node, _| {
            let module = node;

            // If we're at a root node, there is nothing importing this module and we can skip
            // any further validations.
            let Some((parent_node, _)) = parent_info else {
                return Ok(GraphTraversalAction::Continue);
            };
            let parent_module = parent_node;

            // If the module being imported isn't a global css module, there is nothing to
            // validate.
            let module_is_global_css = ResolvedVc::try_downcast_type::<CssModule>(module).is_some();

            if !module_is_global_css {
                return Ok(GraphTraversalAction::Continue);
            }

            let parent_is_css_module =
                ResolvedVc::try_downcast_type::<EcmascriptCssModule>(parent_module).is_some()
                    || ResolvedVc::try_downcast_type::<CssModule>(parent_module).is_some();

            // We also always allow .module css/scss/sass files to import global css files as
            // well.
            if parent_is_css_module {
                return Ok(GraphTraversalAction::Continue);
            }

            candidates.push(CssGlobalImportIssue::new(parent_module, module));

            Ok(GraphTraversalAction::Continue)
        },
        |_, _, _| Ok(()),
        false,
        false,
    )?;

    candidates
        .into_iter()
        .map(async |issue| {
            // We allow the app module to import global CSS, but it may be split into multiple
            // modules, so exempt references by path.
            if issue.parent_module.ident().await?.path == app_module_path {
                return Ok(None);
            }

            let ident = issue.module.ident().await?;
            let path = &ident.path;
            // We allow imports of global CSS files which are inside of `node_modules`.
            // We also allow data URL CSS imports (e.g. `data:text/css,...`) since they
            // are mostly tooling-generated and co-located with the importing components
            Ok(
                if !path.is_in_node_modules() && !path.file_name().starts_with("data:") {
                    Some(issue)
                } else {
                    None
                },
            )
        })
        .try_flat_join()
        .await?
        .into_iter()
        .for_each(|issue| {
            issue.resolved_cell().emit();
        });

    Ok(())
}

/// Validates that the global CSS/SCSS/SASS imports are only valid imports with the following
/// rules:
/// * The import is made from a `node_modules` package
/// * The imported CSS is a `data:` URL module
/// * The import is made from a `.module.css` file
/// * The import is made from the `pages/_app.js`, or equivalent file
#[turbo_tasks::function]
pub async fn validate_pages_css_imports(
    graph: Vc<ModuleGraph>,
    is_single_page: bool,
    entry: Vc<Box<dyn Module>>,
    app_module_path: FileSystemPath,
) -> Result<()> {
    let graphs = graph.iter_graphs().await?;
    graphs
        .iter()
        .map(|graph| {
            validate_pages_css_imports_individual(
                graph.connect(),
                is_single_page,
                entry,
                app_module_path.clone(),
            )
            .as_side_effect()
        })
        .try_join()
        .await?;

    Ok(())
}

#[turbo_tasks::value(shared)]
struct StaticFederationSsrImportIssue {
    importer: ResolvedVc<Box<dyn Module>>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for StaticFederationSsrImportIssue {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.importer.ident().await?.path.clone())
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "A static Module Federation import cannot be compiled for server rendering"
        )))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(rcstr!(
            "In browser-only code such as useEffect, dynamically import the remote specifier \
             itself, not a local module that statically imports it. To load a component with a \
             static remote import, use next/dynamic with ssr: false for that component."
        ))))
    }
}

#[turbo_tasks::function]
async fn validate_federation_ssr_imports_in_layer(
    graph: ResolvedVc<ModuleGraphLayer>,
) -> Result<()> {
    let graph = graph.await?;
    let Some(layer) = graph.graphs.first() else {
        return Ok(());
    };
    let mut importers_by_target = OrderedAutoMap::<_, FxIndexSet<_>>::new();
    graph.traverse_edges_dfs(
        layer.chunk_group_modules(),
        &mut (),
        |parent, target, _| {
            // An ordinary import or re-export is a parallel dependency. A dynamic
            // import has a separate chunk group, and the module-ID reference used
            // by next/dynamic has no chunking edge.
            if let Some((importer, edge)) = parent
                && matches!(edge.chunking_type, ChunkingType::Parallel { .. })
            {
                importers_by_target
                    .entry(target)
                    .or_default()
                    .insert(importer);
            }
            Ok(GraphTraversalAction::Continue)
        },
        |_, _, _| Ok(()),
        /* include_traced= */ false,
        /* include_unused= */ true,
    )?;

    let invalid_targets = importers_by_target
        .into_iter()
        .map(async |(target, importers)| {
            let is_ssr_stub = target
                .ident()
                .await?
                .modifiers
                .contains(&FEDERATION_SSR_STUB_MODIFIER);
            Ok(is_ssr_stub.then_some(importers))
        })
        .try_join()
        .await?;
    let invalid_importers: FxIndexSet<_> =
        invalid_targets.into_iter().flatten().flatten().collect();
    for importer in invalid_importers {
        StaticFederationSsrImportIssue { importer }
            .resolved_cell()
            .emit();
    }
    Ok(())
}

/// Validate each graph layer once. Only SSR resolution can create the marked
/// stub, so a graph containing browser modules can be checked without rejecting
/// real client federation imports.
#[turbo_tasks::function]
pub async fn validate_federation_ssr_imports(graph: ResolvedVc<ModuleGraph>) -> Result<()> {
    graph
        .iter_graphs()
        .await?
        .iter()
        .map(|graph| validate_federation_ssr_imports_in_layer(graph.connect()).as_side_effect())
        .try_join()
        .await?;
    Ok(())
}
