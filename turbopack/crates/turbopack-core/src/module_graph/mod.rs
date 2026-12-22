use std::{
    collections::{BinaryHeap, VecDeque},
    future::Future,
    hash::{Hash, Hasher},
    iter::FusedIterator,
    ops::Deref,
    sync::{Mutex, OnceLock},
};

use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use fixedbitset::FixedBitSet;
use petgraph::{
    Direction,
    graph::{DiGraph, EdgeIndex, NodeIndex},
    visit::{EdgeRef, IntoNodeReferences, NodeIndexable, Reversed},
};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use tracing::{Instrument, Level, Span};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    CollectiblesSource, JoinIterExt, NonLocalValue, OperationVc, ReadRef, ResolvedVc,
    TryFlatJoinIterExt, TryJoinIterExt, ValueToString, Vc,
    debug::ValueDebugFormat,
    graph::{AdjacencyMap, GraphTraversal, Visit, VisitControlFlow},
    util::SharedError,
};
use turbo_tasks_fs::FileSystemPath;

use crate::{
    chunk::{AsyncModuleInfo, ChunkingContext, ChunkingType, MergeableModule, TracedMode},
    ident::AssetIdent,
    issue::{ImportTracer, ImportTraces, Issue, IssueExt, IssueSeverity, analyze::AnalyzeIssue},
    module::{Module, ModuleSideEffects},
    module_graph::{
        async_module_info::{AsyncModulesInfo, compute_async_module_info},
        binding_usage_info::{BindingUsageInfo, UnusedReferenceEdges},
        chunk_group_info::{ChunkGroupEntry, ChunkGroupInfo, compute_chunk_group_info},
        collect::{CollectedModules, collect_graph},
        merged_modules::{MergedModuleInfo, compute_merged_modules},
        module_batches::{ModuleBatchesGraph, compute_module_batches},
        style_groups::{StyleGroups, StyleGroupsAlgorithm, StyleGroupsConfig},
        style_groups_graph::compute_style_groups_graph,
        style_groups_loose::compute_style_groups,
        traced_di_graph::TracedDiGraph,
    },
    reference::{
        ModuleReference, primary_chunkable_referenced_modules,
        referenced_modules_and_affecting_sources,
    },
    resolve::BindingUsage,
};

pub mod always_available;
pub mod async_module_info;
pub mod binding_usage_info;
pub mod chunk_group_info;
pub mod collect;
pub mod merged_modules;
pub mod module_batch;
pub(crate) mod module_batches;
mod side_effect_module_info;
pub mod style_groups;
pub mod style_groups_graph;
pub mod style_groups_loose;
mod traced_di_graph;

pub use self::module_batches::BatchingConfig;

#[derive(
    Debug, Copy, Clone, Eq, PartialOrd, Ord, Hash, PartialEq, Serialize, Deserialize, Encode, Decode,
)]
pub struct GraphNodeIndex {
    graph_idx: u32,
    #[bincode(with_serde)]
    node_idx: NodeIndex,
}
impl GraphNodeIndex {
    fn new(graph_idx: u32, node_idx: NodeIndex) -> Self {
        Self {
            graph_idx,
            node_idx,
        }
    }
}

unsafe impl NonLocalValue for GraphNodeIndex {}

#[derive(
    Debug, Copy, Clone, Eq, PartialOrd, Ord, Hash, PartialEq, NonLocalValue, Encode, Decode,
)]
pub struct GraphEdgeIndex {
    graph_idx: u32,
    #[turbo_tasks(unsafe_ignore)]
    #[bincode(with_serde)]
    edge_idx: EdgeIndex,
}

impl GraphEdgeIndex {
    fn new(graph_idx: u32, edge_idx: EdgeIndex) -> Self {
        Self {
            graph_idx,
            edge_idx,
        }
    }
}

#[turbo_tasks::value]
#[derive(Clone, Debug)]
pub struct VisitedModules {
    pub modules: FxHashMap<ResolvedVc<Box<dyn Module>>, GraphNodeIndex>,
    next_graph_idx: u32,
}

#[turbo_tasks::value_impl]
impl VisitedModules {
    #[turbo_tasks::function(operation)]
    pub fn empty() -> Vc<Self> {
        Self {
            modules: Default::default(),
            next_graph_idx: 0,
        }
        .cell()
    }

    #[turbo_tasks::function(operation)]
    pub async fn from_graph(graph: OperationVc<SingleModuleGraph>) -> Result<Vc<Self>> {
        Ok(Self {
            modules: graph
                .connect()
                .await?
                .enumerate_nodes()
                .flat_map(|(node_idx, module)| match module {
                    SingleModuleGraphNode::Module(module) => Some((
                        *module,
                        GraphNodeIndex {
                            graph_idx: 0,
                            node_idx,
                        },
                    )),
                    SingleModuleGraphNode::VisitedModule { .. } => None,
                })
                .collect(),
            next_graph_idx: 1,
        }
        .cell())
    }

    #[turbo_tasks::function(operation)]
    pub async fn with_incremented_index(this: OperationVc<Self>) -> Result<Vc<Self>> {
        let this = this.connect().await?;
        Ok(Self {
            modules: this.modules.clone(),
            next_graph_idx: this.next_graph_idx + 1,
        }
        .cell())
    }

    #[turbo_tasks::function(operation)]
    pub async fn concatenate(
        this: OperationVc<Self>,
        graph: OperationVc<SingleModuleGraph>,
    ) -> Result<Vc<Self>> {
        let graph = graph.connect().await?;
        let this = this.connect().await?;
        let iter = this
            .modules
            .iter()
            .map(|(module, idx)| (*module, *idx))
            .chain(
                graph
                    .enumerate_nodes()
                    .flat_map(|(node_idx, module)| match module {
                        SingleModuleGraphNode::Module(module) => Some((
                            *module,
                            GraphNodeIndex {
                                graph_idx: this.next_graph_idx,
                                node_idx,
                            },
                        )),
                        SingleModuleGraphNode::VisitedModule { .. } => None,
                    }),
            );

        let mut map = FxHashMap::with_capacity_and_hasher(
            this.modules.len() + graph.number_of_modules,
            Default::default(),
        );
        for (k, v) in iter {
            map.entry(k).or_insert(v);
        }
        map.shrink_to_fit();

        Ok(Self {
            modules: map,
            next_graph_idx: this.next_graph_idx + 1,
        }
        .cell())
    }
}

#[turbo_tasks::value(shared, task_input)]
#[derive(Debug, Clone, Hash, Default)]
pub struct GraphEntries {
    /// The bundled chunk groups (listing their entry modules)
    chunk_groups: Vec<ChunkGroupEntry>,
    /// Traced top-level modules, which are not referenced by chunk_groups but should still be
    /// considered as part of the graph.
    traced_modules: Vec<ResolvedVc<Box<dyn Module>>>,
}

#[turbo_tasks::value_impl]
impl GraphEntries {
    #[turbo_tasks::function]
    pub fn empty() -> Vc<Self> {
        Self::default().cell()
    }
}

impl GraphEntries {
    pub fn new(
        chunk_groups: Vec<ChunkGroupEntry>,
        traced_modules: Vec<ResolvedVc<Box<dyn Module>>>,
    ) -> Self {
        Self {
            chunk_groups,
            traced_modules,
        }
    }
    pub fn from_chunk_groups(chunk_groups: Vec<ChunkGroupEntry>) -> Self {
        Self {
            chunk_groups,
            traced_modules: vec![],
        }
    }

    pub fn concatenate(entries: impl IntoIterator<Item = GraphEntries>) -> Self {
        let (chunk_groups, traced_modules): (Vec<_>, Vec<_>) = entries
            .into_iter()
            .map(|e| (e.chunk_groups, e.traced_modules))
            .unzip();
        Self {
            chunk_groups: chunk_groups.into_iter().flatten().collect(),
            traced_modules: traced_modules.into_iter().flatten().collect(),
        }
    }

    /// Returns both chunk group modules and traced modules.
    pub fn all_modules(&self) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + '_ {
        self.chunk_groups
            .iter()
            .flat_map(|e| e.entries())
            .chain(self.traced_modules.iter().cloned())
    }

    /// Like all_modules, but with a boolean whether the module came from `traced_modules`
    pub fn all_modules_with_is_traced(
        &self,
    ) -> impl Iterator<Item = (ResolvedVc<Box<dyn Module>>, bool)> + '_ {
        self.chunk_groups
            .iter()
            .flat_map(|e| e.entries().map(|m| (m, false)))
            .chain(self.traced_modules.iter().cloned().map(|m| (m, true)))
    }

    /// Returns only the bundled modules, not the traced modules.
    pub fn chunk_group_modules(&self) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + '_ {
        self.chunk_groups.iter().flat_map(|e| e.entries())
    }
}

/// Options controlling what data [`SingleModuleGraph`] collects while walking module references.
/// Passed by value to the graph constructors.
#[turbo_tasks::task_input]
#[derive(Debug, Copy, Clone, Default, PartialEq, Eq, Hash, Encode, Decode)]
pub struct ModuleGraphOptions {
    /// Eagerly resolve and store each module's `ident_string()` `Vc` in its graph node, so the
    /// module-id strategy reads it from the in-memory graph instead of fanning out a
    /// `module.ident_string()` (i.e. `ident().to_string()`) turbo-task launch per module. Only the
    /// whole-app/CLI-build graphs that run the global module-id strategy
    /// (`turbopack::global_module_ids::get_global_module_id_strategy`) need it; other graphs leave
    /// it off to avoid the per-module `to_string` resolve.
    ///
    /// (`ident()` itself is always collected — see [`ModuleGraphSnapshot::module_ident`].)
    pub include_ident_strings: bool,
    /// Eagerly resolve and store each module's `side_effects()` `Vc` in its graph node, so the
    /// side-effect-free aggregation reads it from the in-memory graph instead of fanning out a
    /// `module.side_effects()` turbo-task launch per module. Required by
    /// `compute_side_effect_free_module_info`: that pass `bail!`s on graphs built without this.
    pub include_side_effects: bool,
    /// Eagerly resolve and store each module's `MergeableModule::is_mergeable()` `Vc` in its graph
    /// node, so module merging (scope hoisting) reads it from the in-memory graph instead of
    /// fanning out a `module.is_mergeable()` turbo-task launch per module. Required by
    /// [`compute_merged_modules`]: that pass `bail!`s on graphs built without this. Should be
    /// enabled wherever the chunking context has module merging enabled
    /// ([`ChunkingContext::is_module_merging_enabled`]).
    ///
    /// When set, every `Module` node stores `Some`: the module's real `is_mergeable()` for types
    /// that implement [`MergeableModule`], or a resolved `false` for types that don't (so `None`
    /// unambiguously means "this graph wasn't built with `include_mergeable`").
    ///
    /// [`compute_merged_modules`]: crate::module_graph::merged_modules::compute_merged_modules
    /// [`MergeableModule`]: crate::chunk::MergeableModule
    /// [`ChunkingContext::is_module_merging_enabled`]:
    /// crate::chunk::ChunkingContext::is_module_merging_enabled
    pub include_mergeable: bool,
    /// Whether to walk `ChunkingType::Traced` references.
    pub include_traced: bool,
    /// Whether to read `ModuleReference::binding_usage()`.
    pub include_binding_usage: bool,
    /// Treat every [`ActivatableModule`] in this graph as if it were already activated. This is
    /// for graphs whose consumer can't activate modules on demand, e.g. code evaluated during the
    /// build.
    ///
    /// The graph then follows [`ActivatableModule::activated_references`] instead of
    /// [`Module::references`], so it includes what the module would reference once activated.
    /// Chunk items of activatable modules check [`ModuleGraph::force_activated`] and generate
    /// the code of an active module.
    ///
    /// This only affects this graph. It doesn't change the activation state, so other graphs that
    /// contain the same modules still see them as inactive until they are really activated.
    ///
    /// [`ActivatableModule`]: crate::module::ActivatableModule
    /// [`ActivatableModule::activated_references`]: crate::module::ActivatableModule::activated_references
    pub force_activated: bool,
}

#[turbo_tasks::value(cell = "new", eq = "manual")]
#[derive(Default)]
pub struct SingleModuleGraph {
    pub graph: TracedDiGraph<SingleModuleGraphNode, RefData>,

    /// The number of modules in the graph (excluding VisitedModule nodes)
    pub number_of_modules: usize,

    // Per-module data eagerly resolved at construction, stored as columns indexed by
    // `NodeIndex::index()`. `new_inner` adds every `Module` node before any `VisitedModule` node,
    // so the `Module` nodes are exactly `0..number_of_modules` and each column has one entry per
    // `Module` node; an index past the end is a `VisitedModule` node, whose data lives in the
    // graph that owns it. Consumers read these tracked: the producing tasks were already
    // resolved here, so the read is cheap while still depending on the value.
    /// Always collected: idents have many consumers (NFT, feature usage, module ids, import
    /// tracing).
    idents: Vec<ResolvedVc<AssetIdent>>,
    /// Always collected: `async_module_info()` runs during chunking for every graph.
    is_self_async: Vec<ResolvedVc<bool>>,
    /// `ident().to_string()`, collected with [`ModuleGraphOptions::include_ident_strings`].
    ident_strings: Option<Vec<ResolvedVc<RcStr>>>,
    /// Collected with [`ModuleGraphOptions::include_side_effects`].
    side_effects: Option<Vec<ResolvedVc<ModuleSideEffects>>>,
    /// Collected with [`ModuleGraphOptions::include_mergeable`]: the module's `is_mergeable()`
    /// for types that implement [`MergeableModule`], `false` for the others.
    is_mergeable: Option<Vec<ResolvedVc<bool>>>,

    // NodeIndex isn't necessarily stable (because of swap_remove), but we never remove nodes.
    //
    // HashMaps have nondeterministic order, but this map is only used for lookups (in
    // `get_module`) and not iteration.
    //
    // This contains Vcs, but they are already contained in the graph.
    #[turbo_tasks(unsafe_ignore)]
    #[bincode(with_serde)]
    modules: FxHashMap<ResolvedVc<Box<dyn Module>>, NodeIndex>,

    entries: GraphEntries,

    /// Built with [`ModuleGraphOptions::force_activated`].
    force_activated: bool,

    /// Derived from `entries` and `modules`. Both are immutable after graph construction, and node
    /// indices are stable because graph nodes are never removed.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip, default = "OnceLock::new")]
    entry_nodes: OnceLock<FxHashSet<NodeIndex>>,
}

impl Clone for SingleModuleGraph {
    fn clone(&self) -> Self {
        Self {
            graph: self.graph.clone(),
            number_of_modules: self.number_of_modules,
            idents: self.idents.clone(),
            is_self_async: self.is_self_async.clone(),
            ident_strings: self.ident_strings.clone(),
            side_effects: self.side_effects.clone(),
            is_mergeable: self.is_mergeable.clone(),
            modules: self.modules.clone(),
            entries: self.entries.clone(),
            force_activated: self.force_activated,
            // Never carry derived state into a clone that might be modified before being stored.
            entry_nodes: OnceLock::new(),
        }
    }
}

#[derive(
    Debug,
    Clone,
    Hash,
    Serialize,
    Deserialize,
    Eq,
    PartialEq,
    ValueDebugFormat,
    NonLocalValue,
    Encode,
    Decode,
)]
pub struct RefData {
    pub chunking_type: ChunkingType,
    pub binding_usage: BindingUsage,
    pub reference: ResolvedVc<Box<dyn ModuleReference>>,
}

impl SingleModuleGraph {
    /// Walks the graph starting from the given entries and collects all reachable nodes, skipping
    /// nodes listed in `visited_modules`
    /// The resulting graph's outgoing edges are in reverse order.
    async fn new_inner(
        entries: &GraphEntries,
        visited_modules: &FxHashMap<ResolvedVc<Box<dyn Module>>, GraphNodeIndex>,
        options: ModuleGraphOptions,
    ) -> Result<Vc<Self>> {
        let emit_spans = tracing::enabled!(Level::INFO);
        let root_nodes = entries
            .all_modules_with_is_traced()
            .map(|(e, is_traced)| {
                SingleModuleGraphBuilderNode::new_module(emit_spans, e, is_traced)
            })
            .try_join()
            .await?;

        let node_data = Mutex::new(FxHashMap::default());
        let children_nodes_iter = AdjacencyMap::new()
            .visit(
                root_nodes,
                SingleModuleGraphBuilder {
                    visited_modules,
                    node_data: &node_data,
                    emit_spans,
                    options,
                },
            )
            .await
            .completed()?;
        let node_count = children_nodes_iter.len();

        let edges = children_nodes_iter
            .into_breadth_first_edges()
            .collect::<Vec<_>>();
        // The traversal resolved every module's node data in `edges()`.
        let mut node_data = node_data.into_inner().unwrap();

        let mut graph: DiGraph<SingleModuleGraphNode, RefData> = DiGraph::with_capacity(
            node_count,
            // From real world measurements each module has about 3-4 children
            // If it has more this would cause an additional allocation, but that's fine
            node_count * 4,
        );

        let mut modules: FxHashMap<ResolvedVc<Box<dyn Module>>, NodeIndex> =
            FxHashMap::with_capacity_and_hasher(node_count, Default::default());
        let module_count = node_data.len();
        let mut idents = Vec::with_capacity(module_count);
        let mut is_self_async = Vec::with_capacity(module_count);
        let mut ident_strings = options
            .include_ident_strings
            .then(|| Vec::with_capacity(module_count));
        let mut side_effects = options
            .include_side_effects
            .then(|| Vec::with_capacity(module_count));
        let mut is_mergeable = options
            .include_mergeable
            .then(|| Vec::with_capacity(module_count));
        {
            let _span = tracing::info_span!("build module graph").entered();
            // Synchronous: no `.await` here (the loop holds the `tracing` span guard and many
            // mutable locals across iterations; the per-module `node_data` was resolved during the
            // traversal).

            // Nodes are added in breadth-first order, but all `Module` nodes before any
            // `VisitedModule` node, so the per-module columns line up with `0..number_of_modules`.
            for (_, current) in &edges {
                if let &SingleModuleGraphBuilderNode::Module { module, .. } = current
                    && !modules.contains_key(&module)
                {
                    let data = node_data
                        .remove(&module)
                        .context("the traversal resolves node data for every module it reaches")?;
                    let node_idx = graph.add_node(SingleModuleGraphNode::Module(module));
                    debug_assert_eq!(
                        node_idx.index(),
                        idents.len(),
                        "node indices must line up with the per-module columns"
                    );
                    modules.insert(module, node_idx);
                    idents.push(data.ident);
                    is_self_async.push(data.is_self_async);
                    push_collected(&mut ident_strings, data.ident_string);
                    push_collected(&mut side_effects, data.side_effects);
                    push_collected(&mut is_mergeable, data.is_mergeable);
                }
            }
            for (_, current) in &edges {
                if let &SingleModuleGraphBuilderNode::VisitedModule { module, idx } = current
                    && !modules.contains_key(&module)
                {
                    modules.insert(
                        module,
                        graph.add_node(SingleModuleGraphNode::VisitedModule { idx, module }),
                    );
                }
            }
            for (parent, current) in edges {
                if let Some((SingleModuleGraphBuilderNode::Module { module, .. }, ref_data)) =
                    parent
                {
                    graph.add_edge(modules[&module], modules[&current.module()], ref_data);
                }
            }
        }

        graph.shrink_to_fit();

        #[cfg(debug_assertions)]
        {
            let mut duplicates = FxHashSet::default();
            let mut set = FxHashSet::default();
            for &module in modules.keys() {
                let ident = module.ident_string().await?;
                if !set.insert(ident.clone()) {
                    duplicates.insert(ident);
                }
            }
            if !duplicates.is_empty() {
                use turbo_tasks::TryFlatJoinIterExt;

                let duplicates_clone = duplicates.clone();
                let duplicate_modules = modules
                    .iter()
                    .map(async |(&m, &idx)| {
                        let id = m.ident_string().await?;
                        if duplicates_clone.contains(&id) {
                            // 3 is arbitrary but it is enough to reveal a little bit
                            // of detail.
                            let debug = m.value_debug_format(3).try_to_string().await?;

                            // Collect reverse dependencies (parents) to help
                            // diagnose how this module entered the graph.
                            let parent_modules: Vec<_> = graph
                                .edges_directed(idx, petgraph::Direction::Incoming)
                                .filter_map(|edge| match graph.node_weight(edge.source()) {
                                    Some(SingleModuleGraphNode::Module(m)) => Some(*m),
                                    Some(SingleModuleGraphNode::VisitedModule {
                                        module, ..
                                    }) => Some(*module),
                                    None => None,
                                })
                                .collect();
                            let parents: Vec<String> = parent_modules
                                .iter()
                                .map(async |p| {
                                    let ident = p.ident_string().await?;
                                    Ok((*ident).to_string())
                                })
                                .try_join()
                                .await?;

                            Ok(Some((id, debug, parents)))
                        } else {
                            Ok(None)
                        }
                    })
                    .try_flat_join()
                    .await?;
                // group by ident
                let mut map: FxHashMap<_, Vec<(String, Vec<String>)>> = FxHashMap::default();
                for (key, debug, parents) in duplicate_modules {
                    map.entry(key).or_default().push((debug, parents));
                }
                let result = map
                    .into_iter()
                    .map(|(ident, modules)| {
                        let modules = modules
                            .into_iter()
                            .map(|(debug, parents)| {
                                format!("Module: {debug}, Parents: {parents:?}")
                            })
                            .collect::<Vec<_>>()
                            .join("\n");
                        format!("Ident: {ident}\n{modules}")
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                bail!("Duplicate module idents in graph: {result}");
            }
        }

        let number_of_modules = idents.len();
        debug_assert!(
            graph
                .node_indices()
                .all(|idx| matches!(graph[idx], SingleModuleGraphNode::Module(_))
                    == (idx.index() < number_of_modules)),
            "all Module nodes must come before all VisitedModule nodes"
        );
        debug_assert!(
            [
                ident_strings.as_ref().map(Vec::len),
                side_effects.as_ref().map(Vec::len),
                is_mergeable.as_ref().map(Vec::len),
            ]
            .into_iter()
            .flatten()
            .all(|len| len == number_of_modules),
            "collected columns must have one entry per Module node"
        );
        let graph = SingleModuleGraph {
            graph: TracedDiGraph::new(graph),
            number_of_modules,
            idents,
            is_self_async,
            ident_strings,
            side_effects,
            is_mergeable,
            modules,
            entries: entries.clone(),
            force_activated: options.force_activated,
            entry_nodes: OnceLock::new(),
        }
        .cell();

        turbo_tasks::emit(ResolvedVc::upcast::<Box<dyn ImportTracer>>(
            ModuleGraphImportTracer::new(graph).to_resolved().await?,
        ));
        Ok(graph)
    }

    /// WARNING: using this is discouraged, as it doesn't filter out unused or traced references.
    /// Use iter_reachable_modules or one of the .traverse_* functions instead.
    pub fn iter_nodes(&self) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + '_ {
        self.graph.node_weights().filter_map(|n| match n {
            SingleModuleGraphNode::Module(module) => Some(*module),
            SingleModuleGraphNode::VisitedModule { .. } => None,
        })
    }

    /// Iterates the `Module` nodes with their eagerly-resolved idents. The `Module` nodes are the
    /// first `number_of_modules` nodes, in the same order as the `idents` column.
    pub fn iter_modules_with_idents(
        &self,
    ) -> impl Iterator<Item = (ResolvedVc<Box<dyn Module>>, ResolvedVc<AssetIdent>)> + '_ {
        self.graph
            .node_weights()
            .zip(&self.idents)
            .map(|(node, ident)| (node.module(), *ident))
    }

    fn entry_nodes(&self) -> &FxHashSet<NodeIndex> {
        self.entry_nodes.get_or_init(|| {
            self.entries
                .all_modules()
                .filter_map(|module| self.modules.get(&module).copied())
                .collect()
        })
    }

    /// Returns true if the given module is in this graph and is an entry module.
    ///
    /// Entry modules are tracked explicitly because an entry can have incoming edges when it is
    /// part of a module cycle.
    pub fn has_entry_module(&self, module: ResolvedVc<Box<dyn Module>>) -> bool {
        self.modules
            .get(&module)
            .is_some_and(|index| self.entry_nodes().contains(index))
    }

    /// Iterate over graph entry points
    pub fn chunk_group_modules(&self) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + '_ {
        self.entries.chunk_group_modules()
    }

    /// WARNING: using this is discouraged, as it doesn't filter out unused or traced references.
    /// Use iter_reachable_modules or one of the .traverse_* functions instead.
    pub fn enumerate_nodes(
        &self,
    ) -> impl Iterator<Item = (NodeIndex, &'_ SingleModuleGraphNode)> + '_ {
        self.graph.node_references()
    }

    fn traverse_cycles<'l>(
        &'l self,
        edge_filter: impl Fn(&'l RefData) -> bool,
        mut visit_cycle: impl FnMut(&[&'l ResolvedVc<Box<dyn Module>>]) -> Result<()>,
        graph_idx: u32,
        unused_references_edges: &'l Option<ReadRef<UnusedReferenceEdges>>,
    ) -> Result<()> {
        // See https://en.wikipedia.org/wiki/Tarjan%27s_strongly_connected_components_algorithm, but
        // implemented iteratively instead of recursively.
        //
        // Compared to the standard Tarjan's, this also treated self-references (via
        // `has_self_loop`) as SCCs.

        #[derive(Clone)]
        struct NodeState {
            index: u32,
            lowlink: u32,
            on_stack: bool,
            has_self_loop: bool,
        }
        enum VisitStep {
            UnvisitedNode(NodeIndex),
            EdgeAfterVisit { parent: NodeIndex, child: NodeIndex },
            AfterVisit(NodeIndex),
        }
        let mut node_states = vec![None; self.graph.node_bound()];
        let mut stack = Vec::new();
        let mut visit_stack = Vec::new();
        let mut index = 0;
        let mut scc = Vec::new();
        for initial_index in self.graph.node_indices() {
            // Skip over already visited nodes
            if node_states[initial_index.index()].is_some() {
                continue;
            }
            visit_stack.push(VisitStep::UnvisitedNode(initial_index));
            while let Some(step) = visit_stack.pop() {
                match step {
                    VisitStep::UnvisitedNode(node) => {
                        // A node can be pushed more than once when it has several incoming edges
                        // from the same parent, as they are all pushed before any is visited.
                        if node_states[node.index()].is_some() {
                            continue;
                        }
                        node_states[node.index()] = Some(NodeState {
                            index,
                            lowlink: index,
                            on_stack: true,
                            has_self_loop: false,
                        });
                        index += 1;
                        stack.push(node);
                        visit_stack.push(VisitStep::AfterVisit(node));
                        let mut neighbors = self.graph.neighbors(node).detach();
                        while let Some((edge, succ)) = neighbors.next(&self.graph) {
                            if unused_references_edges.as_ref().is_some_and(|edges| {
                                edges.contains(&GraphEdgeIndex::new(graph_idx, edge))
                            }) {
                                continue;
                            }

                            let edge_weight = self.graph.edge_weight(edge).unwrap();
                            if !edge_filter(edge_weight) {
                                continue;
                            }
                            let node_state = &node_states[succ.index()];
                            if let Some(node_state) = node_state {
                                if node_state.on_stack {
                                    let index = node_state.index;
                                    let parent_state = node_states[node.index()].as_mut().unwrap();
                                    parent_state.lowlink = parent_state.lowlink.min(index);
                                    if succ == node {
                                        parent_state.has_self_loop = true;
                                    }
                                }
                            } else {
                                visit_stack.push(VisitStep::EdgeAfterVisit {
                                    parent: node,
                                    child: succ,
                                });
                                visit_stack.push(VisitStep::UnvisitedNode(succ));
                            }
                        }
                    }
                    VisitStep::EdgeAfterVisit { parent, child } => {
                        let child_state = node_states[child.index()].as_ref().unwrap();
                        let lowlink = child_state.lowlink;

                        let parent_state = node_states[parent.index()].as_mut().unwrap();
                        parent_state.lowlink = parent_state.lowlink.min(lowlink);
                    }
                    VisitStep::AfterVisit(node) => {
                        let node_state = node_states[node.index()].as_ref().unwrap();
                        let node_has_self_loop = node_state.has_self_loop;
                        if node_state.lowlink == node_state.index {
                            loop {
                                let poppped = stack.pop().unwrap();
                                let popped_state = node_states[poppped.index()].as_mut().unwrap();
                                popped_state.on_stack = false;
                                if let SingleModuleGraphNode::Module(module) =
                                    self.graph.node_weight(poppped).unwrap()
                                {
                                    scc.push(module);
                                }
                                if poppped == node {
                                    break;
                                }
                            }
                            if scc.len() > 1 || node_has_self_loop {
                                visit_cycle(&scc)?;
                            }
                            scc.clear();
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[turbo_tasks::value]
struct ModuleGraphImportTracer {
    graph: ResolvedVc<SingleModuleGraph>,
}

#[turbo_tasks::value(shared)]
struct PathToModulesMap {
    map: FxHashMap<FileSystemPath, Vec<ResolvedVc<Box<dyn Module>>>>,
}

#[turbo_tasks::value_impl]
impl ModuleGraphImportTracer {
    #[turbo_tasks::function]
    fn new(graph: ResolvedVc<SingleModuleGraph>) -> Vc<Self> {
        Self::cell(Self { graph })
    }

    // Compute this mapping on demand since it might not always be needed.
    #[turbo_tasks::function]
    async fn path_to_modules(&self) -> Result<Vc<PathToModulesMap>> {
        let graph = self.graph.await?;
        let path_and_modules = graph
            .graph
            .node_references()
            .map(async |(idx, n)| {
                let (module, ident) = match n {
                    SingleModuleGraphNode::Module(module) => (*module, graph.idents[idx.index()]),
                    SingleModuleGraphNode::VisitedModule { module, .. } => {
                        (*module, module.ident().to_resolved().await?)
                    }
                };
                Ok((ident.await?.path.clone(), module))
            })
            .try_join()
            .await?;
        let mut map: FxHashMap<FileSystemPath, Vec<ResolvedVc<Box<dyn Module>>>> =
            FxHashMap::default();
        for (path, module) in path_and_modules {
            map.entry(path).or_default().push(module)
        }
        Ok(PathToModulesMap::cell(PathToModulesMap { map }))
    }
}

#[turbo_tasks::value_impl]
impl ImportTracer for ModuleGraphImportTracer {
    #[turbo_tasks::function]
    async fn get_traces(self: Vc<Self>, path: FileSystemPath) -> Result<Vc<ImportTraces>> {
        let path_to_modules = self.path_to_modules().await?;
        let Some(modules) = path_to_modules.map.get(&path) else {
            return Ok(Vc::default()); // This isn't unusual, the file just might not be in this
            // graph.
        };
        debug_assert!(!modules.is_empty(), "modules should not be an empty vec");
        let graph = &*self.await?.graph.await?;

        let reversed_graph = Reversed(&graph.graph.0);
        // A graph entry may have incoming edges when it participates in a cycle, so roots cannot
        // be inferred from graph topology alone.
        let root_nodes = graph.entry_nodes();
        return Ok(ImportTraces::cell(ImportTraces(
            modules
                .iter()
                .map(async |m| {
                    let Some(&module_idx) = graph.modules.get(m) else {
                        // The only way this could really happen is if `path_to_modules` is computed
                        // from a different graph than graph`.  Just error out.
                        bail!("inconsistent read?")
                    };
                    // Compute the path from this index to an explicit root of the graph.
                    let path = match petgraph::algo::astar(
                        &reversed_graph,
                        module_idx,
                        |n| root_nodes.contains(&n),
                        // Edge weights
                        |e| match e.weight().chunking_type {
                            // Prefer following normal imports/requires when we can
                            ChunkingType::Parallel { .. } => 0,
                            _ => 1,
                        },
                        // `astar` can be accelerated with a distance estimation heuristic, as long
                        // as our estimate is never > the actual distance.
                        // However we don't have a mechanism, so just
                        // estimate 0 which essentially makes this behave like
                        // dijktra's shortest path algorithm.  `petgraph` has an implementation of
                        // dijkstra's but it doesn't report  paths, just distances.
                        // NOTE: dijkstra's with integer weights can be accelerated with incredibly
                        // efficient priority queue structures (basically with only 0 and 1 as
                        // weights you can use a `VecDeque`!).  However,
                        // this is unlikely to be a performance concern.
                        // Furthermore, if computing paths _does_ become a performance concern, the
                        // solution would be a hand written implementation of dijkstras so we can
                        // hoist redundant work out of this loop.
                        |_| 0,
                    ) {
                        Some((_, path)) => path,
                        None => {
                            let module = graph
                                .graph
                                .node_weight(module_idx)
                                .expect("module index must be present in the graph")
                                .module();
                            AnalyzeIssue::new(
                                IssueSeverity::Bug,
                                module.ident(),
                                rcstr!("Module graph is missing an entry point"),
                                rcstr!(
                                    "The module cannot reach any of the explicit entry points in \
                                     its module graph."
                                ),
                                None,
                                None,
                            )
                            .to_resolved()
                            .await?
                            .emit();
                            vec![module_idx]
                        }
                    };

                    // Represent the path as a sequence of AssetIdents
                    // TODO: consider hinting at various transitions (e.g. was this an
                    // import/require/dynamic-import?)
                    let path = path
                        .into_iter()
                        .map(|n| {
                            graph
                                .graph
                                .node_weight(n)
                                .unwrap() // This is safe since `astar`` only returns indices from the graph
                                .module()
                                .ident()
                        })
                        .try_join()
                        .await?;
                    Ok(path)
                })
                .try_join()
                .await?,
        )));
    }
}

/// The ReadRef version of ModuleGraphBase. This is better for eventual consistency, as the graphs
/// aren't awaited multiple times within the same task.
#[turbo_tasks::value(shared, serialization = "skip", eq = "manual", cell = "new")]
pub struct ModuleGraph {
    input_graphs: Vec<OperationVc<SingleModuleGraph>>,
    input_binding_usage: Option<OperationVc<BindingUsageInfo>>,

    snapshot: ModuleGraphSnapshot,
}

#[turbo_tasks::value_impl]
impl ModuleGraph {
    /// Analyze the module graph and potentially remove unused references (by determining the used
    /// exports and removing unused imports).
    #[turbo_tasks::function(operation)]
    pub async fn from_graphs(
        graphs: Vec<OperationVc<SingleModuleGraph>>,
        binding_usage: Option<OperationVc<BindingUsageInfo>>,
    ) -> Result<Vc<Self>> {
        let graph = Self::from_graphs_inner(graphs, binding_usage)
            .read_strongly_consistent()
            .await?;

        Ok(ReadRef::cell(graph))
    }

    #[turbo_tasks::function(operation, root)]
    async fn from_graphs_inner(
        graphs: Vec<OperationVc<SingleModuleGraph>>,
        binding_usage: Option<OperationVc<BindingUsageInfo>>,
    ) -> Result<Vc<ModuleGraph>> {
        Ok(ModuleGraph {
            input_graphs: graphs.clone(),
            input_binding_usage: binding_usage,
            snapshot: ModuleGraphSnapshot {
                graphs: graphs.iter().map(|g| g.connect()).try_join().await?,
                skip_visited_module_children: false,
                graph_idx_override: None,
                unused_references_edges: if let Some(binding_usage) = binding_usage {
                    Some(binding_usage.connect().unused_references_edges().await?)
                } else {
                    None
                },
                entry_ranks: OnceLock::new(),
            },
        }
        .cell())
    }

    /// Whether the graph was built with [`ModuleGraphOptions::force_activated`], so its
    /// activatable modules have to generate the code of an active module. Errors if the graph
    /// combines graphs built with and without it, since activatable modules in the others would
    /// lack the references that active code needs.
    #[turbo_tasks::function]
    pub async fn force_activated(self: Vc<Self>) -> Result<Vc<bool>> {
        let this = self.await?;
        let graphs = &this.snapshot.graphs;
        let force_activated = graphs.iter().any(|graph| graph.force_activated);
        if force_activated && !graphs.iter().all(|graph| graph.force_activated) {
            bail!("graphs built with and without `force_activated` can't be combined");
        }
        Ok(Vc::cell(force_activated))
    }

    #[turbo_tasks::function]
    pub async fn collected_modules(self: Vc<Self>) -> Result<Vc<CollectedModules>> {
        collect_graph(self).await
    }

    #[turbo_tasks::function]
    pub async fn chunk_group_info(self: Vc<Self>) -> Result<Vc<ChunkGroupInfo>> {
        let collected_modules = self.collected_modules().await?;
        compute_chunk_group_info(&*self.await?, &collected_modules).await
    }

    #[turbo_tasks::function]
    pub async fn merged_modules(self: Vc<Self>) -> Result<Vc<MergedModuleInfo>> {
        compute_merged_modules(self).await
    }

    #[turbo_tasks::function]
    pub async fn module_batches(
        self: Vc<Self>,
        config: Vc<BatchingConfig>,
    ) -> Result<Vc<ModuleBatchesGraph>> {
        compute_module_batches(self, &*config.await?).await
    }

    #[turbo_tasks::function]
    pub async fn style_groups(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        config: StyleGroupsConfig,
    ) -> Result<Vc<StyleGroups>> {
        match &config.algorithm {
            StyleGroupsAlgorithm::Default => {
                compute_style_groups(self, chunking_context, &config).await
            }
            StyleGroupsAlgorithm::Graph {
                weight_distribution,
                request_cost,
            } => {
                compute_style_groups_graph(
                    self,
                    chunking_context,
                    request_cost.get(),
                    weight_distribution.get(),
                    config.max_chunk_size as u64,
                )
                .await
            }
        }
    }

    #[turbo_tasks::function(root)]
    pub async fn async_module_info(self: Vc<Self>) -> Result<Vc<AsyncModulesInfo>> {
        // `compute_async_module_info` calls `module.is_self_async()`, so we need to again ignore
        // all issues such that they aren't emitted multiple times.
        async move {
            let result_op = compute_async_module_info(self.to_resolved().await?);
            let result_vc = result_op.resolve().strongly_consistent().await?;
            result_op.drop_collectibles::<Box<dyn Issue>>();
            anyhow::Ok(*result_vc)
        }
        .instrument(tracing::info_span!("compute async module info"))
        .await
    }

    /// Whether the graph contains any async module (see [`ModuleGraph::async_module_info`]).
    ///
    /// Prefer this over reading the whole [`AsyncModulesInfo`] set just to check emptiness: the
    /// result is a `bool` cell, so dependents are only invalidated when the set transitions
    /// between empty and nonempty, not on every change of its members.
    #[turbo_tasks::function]
    pub async fn has_async_modules(self: Vc<Self>) -> Result<Vc<bool>> {
        Ok(Vc::cell(!self.async_module_info().await?.is_empty()))
    }

    #[turbo_tasks::function]
    pub async fn referenced_async_modules(
        self: Vc<Self>,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<AsyncModuleInfo>> {
        let graph_ref = self.await?;
        let async_module_info = self.async_module_info();

        let entry = graph_ref.get_entry(module)?;
        let referenced_modules = graph_ref
            .iter_graphs_neighbors_rev(entry, Direction::Outgoing, false, false)
            .filter(|(edge_idx, _)| {
                let ty = graph_ref.get_edge(*edge_idx).unwrap();
                ty.chunking_type.is_inherit_async()
            })
            .map(|(_, child_idx)| anyhow::Ok(graph_ref.get_node(child_idx)?.module()))
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .rev()
            .map(async |m| Ok(async_module_info.is_async(m).await?.then_some(*m)))
            .try_flat_join()
            .await?;

        Ok(AsyncModuleInfo::new(referenced_modules))
    }

    /// Returns the underlying graphs as a list, to be used for individual graph traversals.
    #[turbo_tasks::function]
    pub fn iter_graphs(&self) -> Vc<ModuleGraphLayers> {
        Vc::cell(
            self.input_graphs
                .iter()
                .enumerate()
                .map(|(graph_idx, graph)| {
                    ModuleGraphLayer::new(*graph, graph_idx as u32, self.input_binding_usage)
                })
                .collect(),
        )
    }
}

impl Deref for ModuleGraph {
    type Target = ModuleGraphSnapshot;

    fn deref(&self) -> &Self::Target {
        &self.snapshot
    }
}

#[turbo_tasks::value(shared, serialization = "skip", eq = "manual", cell = "new")]
pub struct ModuleGraphLayer {
    snapshot: ModuleGraphSnapshot,
}

#[turbo_tasks::value_impl]
impl ModuleGraphLayer {
    #[turbo_tasks::function(operation, root)]
    async fn new(
        graph: OperationVc<SingleModuleGraph>,
        graph_idx: u32,
        binding_usage: Option<OperationVc<BindingUsageInfo>>,
    ) -> Result<Vc<Self>> {
        Ok(Self {
            snapshot: ModuleGraphSnapshot {
                graphs: vec![graph.connect().await?],
                skip_visited_module_children: true,
                graph_idx_override: Some(graph_idx),
                unused_references_edges: if let Some(binding_usage) = binding_usage {
                    Some(binding_usage.connect().unused_references_edges().await?)
                } else {
                    None
                },
                entry_ranks: OnceLock::new(),
            },
        }
        .cell())
    }
}

impl Deref for ModuleGraphLayer {
    type Target = ModuleGraphSnapshot;

    fn deref(&self) -> &Self::Target {
        &self.snapshot
    }
}

#[turbo_tasks::value(transparent)]
pub struct ModuleGraphLayers(Vec<OperationVc<ModuleGraphLayer>>);

/// The reverse postorder rank of each module, see [`ModuleGraphSnapshot::reverse_postorder_ranks`].
type ModuleRanks = FxHashMap<ResolvedVc<Box<dyn Module>>, usize>;

/// This struct provides traversal functionality for the module graph.
///
/// Some edges might be ignored during traversal: unused references listed in
/// unused_references_edges and references with ChunkingType::Traced are skipped by default (can be
/// overridden in some functions via the include_unused and include_traced parameters).
///
/// The API across the functions is pretty consistent, apart from:
/// - traverse_edges_fixed_point_with_priority additionally provides the GraphEdgeIndex
/// - traverse_edges_dfs is the only function with include_traced and include_unused
#[derive(ValueDebugFormat, NonLocalValue)]
pub struct ModuleGraphSnapshot {
    // TODO make this non-public
    pub graphs: Vec<ReadRef<SingleModuleGraph>>,
    /// Whether to simply ignore SingleModuleGraphNode::VisitedModule during traversals. For single
    /// module graph usecases, this is what you want. For the whole graph, there should be an
    /// error.
    skip_visited_module_children: bool,

    graph_idx_override: Option<u32>,

    /// The edges of unused references (from [`BindingUsageInfo::unused_references_edges`]), which
    /// are skipped during traversals.
    unused_references_edges: Option<ReadRef<UnusedReferenceEdges>>,

    /// Lazily computed [`Self::entry_ranks`] (or the error computing them). Derived from the
    /// immutable graphs, so it never needs to be invalidated.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    entry_ranks: OnceLock<Result<ModuleRanks, SharedError>>,
}

impl ModuleGraphSnapshot {
    fn get_entry(&self, entry: ResolvedVc<Box<dyn Module>>) -> Result<GraphNodeIndex> {
        if self.graph_idx_override.is_some() {
            debug_assert_eq!(self.graphs.len(), 1,);
        }

        let Some(idx) = self
            .graphs
            .iter()
            .enumerate()
            .find_map(|(graph_idx, graph)| {
                graph.modules.get(&entry).map(|node_idx| GraphNodeIndex {
                    graph_idx: self.graph_idx_override.unwrap_or(graph_idx as u32),
                    node_idx: *node_idx,
                })
            })
        else {
            bail!("Couldn't find entry module {entry:?} in module graph");
        };
        Ok(idx)
    }

    /// The entry modules of all chunk groups of all graphs.
    pub fn all_chunk_group_entries(&self) -> impl Iterator<Item = &ChunkGroupEntry> + '_ {
        self.graphs
            .iter()
            .flat_map(|g| g.entries.chunk_groups.iter())
    }

    /// The entry modules of all chunk groups of all graphs.
    pub fn all_chunk_group_entry_modules(
        &self,
    ) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + '_ {
        self.graphs
            .iter()
            .flat_map(|g| g.entries.chunk_group_modules())
    }

    /// The entry modules of all chunk groups of all graphs. Includes traced entry modules
    pub fn all_entry_modules(&self) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + '_ {
        self.graphs.iter().flat_map(|g| g.entries.all_modules())
    }

    fn get_graph(&self, graph_idx: u32) -> &ReadRef<SingleModuleGraph> {
        if self.graph_idx_override.is_some() {
            self.graphs.first().unwrap()
        } else {
            &self.graphs[graph_idx as usize]
        }
    }

    fn get_node(&self, node: GraphNodeIndex) -> Result<&SingleModuleGraphNode> {
        let graph = self.get_graph(node.graph_idx);
        graph
            .graph
            .node_weight(node.node_idx)
            .context("Expected graph node")
    }

    fn get_edge(&self, edge: GraphEdgeIndex) -> Result<&RefData> {
        let graph = self.get_graph(edge.graph_idx);
        graph
            .graph
            .edge_weight(edge.edge_idx)
            .context("Expected graph node")
    }

    fn should_visit_node(&self, node: &SingleModuleGraphNode, direction: Direction) -> bool {
        if self.skip_visited_module_children && direction == Direction::Outgoing {
            !matches!(node, SingleModuleGraphNode::VisitedModule { .. })
        } else {
            true
        }
    }

    /// WARNING: using this is discouraged, as it doesn't filter out unused or traced references.
    /// Use iter_reachable_modules or one of the .traverse_* functions instead.
    pub fn enumerate_nodes(
        &self,
    ) -> impl Iterator<Item = (NodeIndex, &'_ SingleModuleGraphNode)> + '_ {
        self.graphs.iter().flat_map(|g| g.enumerate_nodes())
    }

    /// WARNING: using this is discouraged, as it doesn't filter out unused or traced references.
    /// Use iter_reachable_modules or one of the .traverse_* functions instead.
    pub fn iter_nodes(&self) -> impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + '_ {
        self.graphs.iter().flat_map(|g| g.iter_nodes())
    }

    /// Iterate the edges of a node REVERSED!
    fn iter_graphs_neighbors_rev<'a>(
        &'a self,
        node: GraphNodeIndex,
        direction: Direction,
        include_traced: bool,
        include_unused: bool,
    ) -> impl Iterator<Item = (GraphEdgeIndex, GraphNodeIndex)> + 'a {
        let graph = &*self.get_graph(node.graph_idx).graph;

        if cfg!(debug_assertions) && direction == Direction::Outgoing {
            let node_weight = graph.node_weight(node.node_idx).unwrap();
            if let SingleModuleGraphNode::VisitedModule { .. } = node_weight {
                panic!("iter_graphs_neighbors_rev called on VisitedModule node");
            }
        }

        let mut walker = graph.neighbors_directed(node.node_idx, direction).detach();
        std::iter::from_fn(move || {
            while let Some((edge_idx, succ_idx)) = walker.next(graph) {
                let edge_idx = GraphEdgeIndex::new(node.graph_idx, edge_idx);
                if !include_unused
                    && self
                        .unused_references_edges
                        .as_ref()
                        .is_some_and(|edges| edges.contains(&edge_idx))
                {
                    // Don't just return None here, that would end the iterator
                    continue;
                }

                if !include_traced && self.get_edge(edge_idx).unwrap().chunking_type.is_traced() {
                    continue;
                }

                return Some((edge_idx, GraphNodeIndex::new(node.graph_idx, succ_idx)));
            }
            None
        })
    }

    /// Returns a map of all modules in the graphs to their identifiers.
    /// This is primarily useful for debugging.
    pub async fn get_ids(&self) -> Result<FxHashMap<ResolvedVc<Box<dyn Module>>, ReadRef<RcStr>>> {
        self.iter_nodes()
            .map(async |n| Ok((n, n.ident_string().await?)))
            .join()
            .await
            .into_iter()
            .collect()
    }

    /// Returns a module's eagerly-resolved `AssetIdent` `Vc`. Idents are always collected, and
    /// `get_entry` only resolves a module to its `Module` node, so this always finds one. The
    /// returned `ResolvedVc` is read tracked by callers.
    pub fn module_ident(
        &self,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<ResolvedVc<AssetIdent>> {
        let idx = self.get_entry(module)?;
        self.node_ident(idx)
            .context("get_entry resolves a module to its Module node")
    }

    /// Returns a module's eagerly-resolved `ident_string()` `Vc`.
    ///
    /// Requires the graph to have been built with [`ModuleGraphOptions::include_ident_strings`];
    /// `bail!`s otherwise. Asking a graph for an ident string it never collected is a programming
    /// error — only the whole-app/CLI-build graphs that run the module-id strategy set the bit, and
    /// those are exactly the graphs this is called on.
    pub fn module_ident_string(
        &self,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<ResolvedVc<RcStr>> {
        let idx = self.get_entry(module)?;
        node_column(
            &self.get_graph(idx.graph_idx).ident_strings,
            idx,
            "module_ident_string() requires the module graph to be built with \
             `ModuleGraphOptions::include_ident_strings`",
        )?
        .context("get_entry resolves a module to its Module node")
    }

    /// The eagerly-resolved ident of a `Module` node, or `None` for a `VisitedModule` node (whose
    /// ident lives in the graph that owns the module).
    pub fn node_ident(&self, node: GraphNodeIndex) -> Option<ResolvedVc<AssetIdent>> {
        self.get_graph(node.graph_idx)
            .idents
            .get(node.node_idx.index())
            .copied()
    }

    /// The eagerly-resolved `is_self_async()` of a `Module` node, or `None` for a `VisitedModule`
    /// node.
    pub fn node_is_self_async(&self, node: GraphNodeIndex) -> Option<ResolvedVc<bool>> {
        self.get_graph(node.graph_idx)
            .is_self_async
            .get(node.node_idx.index())
            .copied()
    }

    /// The eagerly-resolved `side_effects()` of a `Module` node, or `None` for a `VisitedModule`
    /// node. `bail!`s unless the graph was built with
    /// [`ModuleGraphOptions::include_side_effects`].
    pub fn node_side_effects(
        &self,
        node: GraphNodeIndex,
    ) -> Result<Option<ResolvedVc<ModuleSideEffects>>> {
        node_column(
            &self.get_graph(node.graph_idx).side_effects,
            node,
            "side effects require the module graph to be built with \
             `ModuleGraphOptions::include_side_effects`",
        )
    }

    /// The eagerly-resolved `is_mergeable()` of a `Module` node (`false` for modules that don't
    /// implement [`MergeableModule`]), or `None` for a `VisitedModule` node. `bail!`s unless the
    /// graph was built with [`ModuleGraphOptions::include_mergeable`].
    pub fn node_is_mergeable(&self, node: GraphNodeIndex) -> Result<Option<ResolvedVc<bool>>> {
        node_column(
            &self.get_graph(node.graph_idx).is_mergeable,
            node,
            "mergeability requires the module graph to be built with \
             `ModuleGraphOptions::include_mergeable`",
        )
    }

    /// Iterates every `Module` node of every graph with its eagerly-resolved ident. Unlike
    /// [`Self::module_ident`], this needs no lookup per module.
    pub fn iter_modules_with_idents(
        &self,
    ) -> impl Iterator<Item = (ResolvedVc<Box<dyn Module>>, ResolvedVc<AssetIdent>)> + '_ {
        self.graphs
            .iter()
            .flat_map(|g| g.iter_modules_with_idents())
    }

    /// Traverses all reachable nodes exactly once and calls the visitor.
    ///
    /// * `entries` - The entry modules to start the traversal from
    /// * `state` mutable state to be shared across the visitors
    /// * `visit_preorder` - Called before visiting the children of a node.
    ///    - Receives the module and the `state`
    ///    - Can return [GraphTraversalAction]s to control the traversal
    /// * `visit_postorder` - Called after visiting children of a node.
    pub fn traverse_nodes_dfs<S>(
        &self,
        entries: impl IntoIterator<Item = ResolvedVc<Box<dyn Module>>>,
        state: &mut S,
        visit_preorder: impl Fn(ResolvedVc<Box<dyn Module>>, &mut S) -> Result<GraphTraversalAction>,
        mut visit_postorder: impl FnMut(ResolvedVc<Box<dyn Module>>, &mut S) -> Result<()>,
    ) -> Result<()> {
        let entries = entries.into_iter().collect::<Vec<_>>();

        enum Pass {
            Visit,
            ExpandAndVisit,
        }
        let mut stack: Vec<(Pass, GraphNodeIndex)> = Vec::with_capacity(entries.len());
        for entry in entries.into_iter().rev() {
            stack.push((Pass::ExpandAndVisit, self.get_entry(entry)?));
        }
        let mut expanded = FxHashSet::default();
        while let Some((pass, current)) = stack.pop() {
            let current_node = self.get_node(current)?;
            match pass {
                Pass::Visit => {
                    visit_postorder(current_node.module(), state)?;
                }
                Pass::ExpandAndVisit => {
                    if !expanded.insert(current) {
                        continue;
                    }
                    let action = visit_preorder(current_node.module(), state)?;
                    if action == GraphTraversalAction::Exclude {
                        continue;
                    }
                    stack.push((Pass::Visit, current));
                    if action == GraphTraversalAction::Continue
                        && self.should_visit_node(current_node, Direction::Outgoing)
                    {
                        let current = current_node
                            .target_idx(Direction::Outgoing)
                            .unwrap_or(current);
                        stack.extend(
                            self.iter_graphs_neighbors_rev(
                                current,
                                Direction::Outgoing,
                                false,
                                false,
                            )
                            .map(|(_, child)| (Pass::ExpandAndVisit, child)),
                        );
                    }
                }
            }
        }

        Ok(())
    }

    /// Traverses all reachable edges exactly once and calls the visitor with the edge source and
    /// target.
    ///
    /// This means that target nodes can be revisited (once per incoming edge).
    ///
    /// * `entry` - The entry module to start the traversal from
    /// * `visitor` - Called before visiting the children of a node.
    ///    - Receives (originating &SingleModuleGraphNode, edge &ChunkingType), target
    ///      &SingleModuleGraphNode, state &S
    ///    - Can return [GraphTraversalAction]s to control the traversal
    pub fn traverse_edges_bfs(
        &self,
        entries: impl IntoIterator<Item = ResolvedVc<Box<dyn Module>>>,
        mut visitor: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData)>,
            ResolvedVc<Box<dyn Module>>,
        ) -> Result<GraphTraversalAction>,
    ) -> Result<()> {
        let mut queue = VecDeque::from(
            entries
                .into_iter()
                .map(|e| self.get_entry(e))
                .collect::<Result<Vec<_>>>()?,
        );
        let mut visited = FxHashSet::default();
        for entry_node in &queue {
            visitor(None, self.get_node(*entry_node)?.module())?;
        }
        while let Some(node) = queue.pop_front() {
            if visited.insert(node) {
                let node_weight = self.get_node(node)?;
                for (edge, succ) in
                    self.iter_graphs_neighbors_rev(node, Direction::Outgoing, false, false)
                {
                    let succ_weight = self.get_node(succ)?;
                    let action = visitor(
                        Some((node_weight.module(), self.get_edge(edge)?)),
                        succ_weight.module(),
                    )?;
                    if !self.should_visit_node(succ_weight, Direction::Outgoing) {
                        continue;
                    }
                    let succ = succ_weight.target_idx(Direction::Outgoing).unwrap_or(succ);
                    if !visited.contains(&succ) && action == GraphTraversalAction::Continue {
                        queue.push_back(succ);
                    }
                }
            }
        }

        Ok(())
    }

    /// Traverses all edges exactly once (in an unspecified order) and calls the visitor with the
    /// edge source and target.
    ///
    /// This means that target nodes can be revisited (once per incoming edge).
    ///
    /// * `visitor` - Called before visiting the children of a node.
    ///    - Receives (originating &SingleModuleGraphNode, edge &ChunkingType), target
    ///      &SingleModuleGraphNode
    pub fn traverse_edges_unordered(
        &self,
        mut visitor: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData)>,
            ResolvedVc<Box<dyn Module>>,
        ) -> Result<()>,
    ) -> Result<()> {
        // Despite the name we need to do a DFS to respect 'reachability' if an edge was trimmed we
        // should not follow it, and this is a reasonable way to do that.
        self.traverse_edges_dfs(
            self.all_chunk_group_entry_modules(),
            &mut (),
            |parent, target, _| {
                visitor(parent, target)?;
                Ok(GraphTraversalAction::Continue)
            },
            |_, _, _| Ok(()),
            false,
            false,
        )
    }

    /// Traverses all reachable edges in dfs order. The preorder visitor can be used to
    /// forward state down the graph, and to skip subgraphs
    ///
    /// Use this to collect modules in evaluation order.
    ///
    /// Target nodes can be revisited (once per incoming edge) in the preorder_visitor, in the post
    /// order visitor they are visited exactly once with the first edge they were discovered with.
    /// Edges are traversed in normal order, so should correspond to reference order.
    ///
    /// * `entries` - The entry modules to start the traversal from
    /// * `state` - The state to be passed to the visitors
    /// * `visit_preorder` - Called before visiting the children of a node.
    ///    - Receives: (originating &SingleModuleGraphNode, edge &ChunkingType), target
    ///      &SingleModuleGraphNode, state &S
    ///    - Can return [GraphTraversalAction]s to control the traversal
    /// * `visit_postorder` - Called after visiting the children of a node. Return
    ///    - Receives: (originating &SingleModuleGraphNode, edge &ChunkingType), target
    ///      &SingleModuleGraphNode, state &S
    /// * `include_traced` - Include references with ChunkingType::Traced.
    /// * `include_unused` - Include references marked unused by binding usage.
    pub fn traverse_edges_dfs<S>(
        &self,
        entries: impl IntoIterator<Item = ResolvedVc<Box<dyn Module>>>,
        state: &mut S,
        visit_preorder: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData)>,
            ResolvedVc<Box<dyn Module>>,
            &mut S,
        ) -> Result<GraphTraversalAction>,
        visit_postorder: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData)>,
            ResolvedVc<Box<dyn Module>>,
            &mut S,
        ) -> Result<()>,
        include_traced: bool,
        include_unused: bool,
    ) -> Result<()> {
        self.traverse_edges_dfs_impl::<S>(
            entries,
            state,
            visit_preorder,
            visit_postorder,
            Direction::Outgoing,
            include_traced,
            include_unused,
        )
    }

    /// Traverses all reachable edges in dfs order over the reversed graph. The preorder visitor can
    /// be used to forward state up the graph, and to skip subgraphs
    ///
    /// Target nodes can be revisited (once per incoming edge) in the preorder_visitor, in the post
    /// order visitor they are visited exactly once with the first edge they were discovered with.
    /// Edges are traversed in normal order, so should correspond to reference order.
    ///
    /// * `entries` - The entry modules to start the traversal from
    /// * `state` - The state to be passed to the visitors
    /// * `visit_preorder` - Called before visiting the children of a node.
    ///    - Receives: (originating &SingleModuleGraphNode, edge &ChunkingType), target
    ///      &SingleModuleGraphNode, state &S
    ///    - Can return [GraphTraversalAction]s to control the traversal
    /// * `visit_postorder` - Called after visiting the parents of a node. Return
    ///    - Receives: (originating &SingleModuleGraphNode, edge &ChunkingType), target
    ///      &SingleModuleGraphNode, state &S
    pub fn traverse_edges_reverse_dfs<S>(
        &self,
        entries: impl IntoIterator<Item = ResolvedVc<Box<dyn Module>>>,
        state: &mut S,
        visit_preorder: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData)>,
            ResolvedVc<Box<dyn Module>>,
            &mut S,
        ) -> Result<GraphTraversalAction>,
        visit_postorder: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData)>,
            ResolvedVc<Box<dyn Module>>,
            &mut S,
        ) -> Result<()>,
    ) -> Result<()> {
        self.traverse_edges_dfs_impl::<S>(
            entries,
            state,
            visit_preorder,
            visit_postorder,
            Direction::Incoming,
            false,
            false,
        )
    }

    fn traverse_edges_dfs_impl<S>(
        &self,
        entries: impl IntoIterator<Item = ResolvedVc<Box<dyn Module>>>,
        state: &mut S,
        mut visit_preorder: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData)>,
            ResolvedVc<Box<dyn Module>>,
            &mut S,
        ) -> Result<GraphTraversalAction>,
        mut visit_postorder: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData)>,
            ResolvedVc<Box<dyn Module>>,
            &mut S,
        ) -> Result<()>,
        direction: Direction,
        include_traced: bool,
        include_unused: bool,
    ) -> Result<()> {
        if direction == Direction::Incoming {
            debug_assert!(
                self.skip_visited_module_children,
                "Can only trace reverse edges in a single layer graph. We do not model cross \
                 graph reverse edges"
            );
        }
        let entries = entries.into_iter().collect::<Vec<_>>();

        enum Pass {
            Visit,
            ExpandAndVisit,
        }
        #[allow(clippy::type_complexity)] // This is a temporary internal structure
        let mut stack: Vec<(
            Pass,
            Option<(GraphNodeIndex, GraphEdgeIndex)>,
            GraphNodeIndex,
        )> = Vec::with_capacity(entries.len());
        for entry in entries.into_iter().rev() {
            stack.push((Pass::ExpandAndVisit, None, self.get_entry(entry)?));
        }
        let mut expanded = FxHashSet::default();
        while let Some((pass, parent, current)) = stack.pop() {
            let parent_arg = match parent {
                Some((parent_node, parent_edge)) => Some((
                    self.get_node(parent_node)?.module(),
                    self.get_edge(parent_edge)?,
                )),
                None => None,
            };
            let current_node = self.get_node(current)?;
            match pass {
                Pass::Visit => {
                    visit_postorder(parent_arg, current_node.module(), state)?;
                }
                Pass::ExpandAndVisit => {
                    let action = visit_preorder(parent_arg, current_node.module(), state)?;
                    if action == GraphTraversalAction::Exclude {
                        continue;
                    }
                    stack.push((Pass::Visit, parent, current));
                    if action == GraphTraversalAction::Continue
                        && expanded.insert(current)
                        && self.should_visit_node(current_node, direction)
                    {
                        let current = current_node.target_idx(direction).unwrap_or(current);
                        stack.extend(
                            self.iter_graphs_neighbors_rev(
                                current,
                                direction,
                                include_traced,
                                include_unused,
                            )
                            .map(|(edge, child)| {
                                (Pass::ExpandAndVisit, Some((current, edge)), child)
                            }),
                        );
                    }
                }
            }
        }

        Ok(())
    }

    /// Traverse all cycles in the graph (where the edge filter returns true for the whole cycle)
    /// and call the visitor with the nodes in the cycle.
    /// Notably, module self-references are also treated as cycles.
    pub fn traverse_cycles(
        &self,
        edge_filter: impl Fn(&RefData) -> bool,
        mut visit_cycle: impl FnMut(&[&ResolvedVc<Box<dyn Module>>]) -> Result<()>,
    ) -> Result<()> {
        for (graph_idx, graph) in self.graphs.iter().enumerate() {
            graph.traverse_cycles(
                &edge_filter,
                &mut visit_cycle,
                graph_idx as u32,
                &self.unused_references_edges,
            )?;
        }
        Ok(())
    }

    /// Computes a priority for [`Self::traverse_edges_fixed_point_with_priority`] that
    /// minimizes the number of retraversals, as the *reverse postorder* of a depth-first search
    /// from `entries`.
    ///
    /// Every module reachable from `entries` (following the same edges as the fixed point
    /// traversal: traced and unused references are ignored) gets a unique rank. For every
    /// reference that is not a back edge of the depth-first search (every reference outside of a
    /// cycle is never a back edge), the importing module has a lower rank than the imported
    /// module. When the graph has no cycles, visiting lower ranks first (e.g. using
    /// [`std::cmp::Reverse`] as the priority, as the traversal visits high priorities first)
    /// therefore visits every module only after all of the modules importing it, so each module is
    /// visited exactly once. In contrast to using the BFS depth, a module is not revisited just
    /// because a longer path to it is processed later. Modules in or after a cycle can still be
    /// visited multiple times.
    ///
    /// Runs in linear time and without recursion.
    ///
    /// Must be called on the whole graph, not on an individual graph layer (where `VisitedModule`
    /// nodes can't be resolved).
    ///
    /// Use [`Self::entry_ranks`] for the ranks from the entries of the graph, which are computed
    /// once per snapshot. This is only for other roots, e.g. a subset of the entries.
    fn reverse_postorder_ranks(
        &self,
        entries: impl IntoIterator<Item = ResolvedVc<Box<dyn Module>>>,
    ) -> Result<FxHashMap<ResolvedVc<Box<dyn Module>>, usize>> {
        assert!(
            !self.skip_visited_module_children && self.graph_idx_override.is_none(),
            "reverse_postorder_ranks musn't be called on individual graphs"
        );
        // Nodes are identified by their canonical node (i.e. never a `VisitedModule`), which is
        // the node the fixed point traversal expands.
        let canonical = |node: GraphNodeIndex| -> Result<GraphNodeIndex> {
            Ok(self
                .get_node(node)?
                .target_idx(Direction::Outgoing)
                .unwrap_or(node))
        };

        // Node indices of a `DiGraph` are dense, so a bitset per graph tracks the visited nodes.
        let mut visited = self
            .graphs
            .iter()
            .map(|g| FixedBitSet::with_capacity(g.graph.node_count()))
            .collect::<Vec<_>>();
        // Marks `node` as visited, returns whether it wasn't visited before.
        let mut visit =
            |node: GraphNodeIndex| !visited[node.graph_idx as usize].put(node.node_idx.index());

        let mut postorder: Vec<GraphNodeIndex> = Vec::with_capacity(
            self.graphs
                .iter()
                .map(|g| g.graph.node_count())
                .sum::<usize>(),
        );
        let mut stack = Vec::new();
        for entry in entries {
            let entry = canonical(self.get_entry(entry)?)?;
            if !visit(entry) {
                continue;
            }
            stack.push((
                entry,
                self.iter_graphs_neighbors_rev(entry, Direction::Outgoing, false, false),
            ));
            while let Some((node, children)) = stack.last_mut() {
                if let Some((_, child)) = children.next() {
                    let child = canonical(child)?;
                    if visit(child) {
                        stack.push((
                            child,
                            self.iter_graphs_neighbors_rev(
                                child,
                                Direction::Outgoing,
                                false,
                                false,
                            ),
                        ));
                    }
                } else {
                    postorder.push(*node);
                    stack.pop();
                }
            }
        }

        let count = postorder.len();
        let mut ranks = FxHashMap::with_capacity_and_hasher(count, Default::default());
        for (i, node) in postorder.into_iter().enumerate() {
            ranks.insert(self.get_node(node)?.module(), count - 1 - i);
        }
        Ok(ranks)
    }

    /// A priority for [`Self::traverse_edges_fixed_point_with_priority`] that minimizes the number
    /// of retraversals: the rank of every module reachable from the entries of the graph, i.e. the
    /// entries of its chunk groups ([`Self::all_chunk_group_entry_modules`]), in the *reverse
    /// postorder* of a depth-first search from them.
    ///
    /// Traced and unused references are ignored, like in the fixed point traversal. For every
    /// reference outside of a cycle, the importing module has a lower rank than the imported
    /// module. So when the graph has no cycles, visiting lower ranks first (e.g. using
    /// [`std::cmp::Reverse`] as the priority, as the traversal visits high priorities first) visits
    /// every module only after all of the modules importing it, i.e. exactly once. Modules in or
    /// after a cycle can still be visited multiple times.
    ///
    /// They are computed on the first call and cached in this snapshot, so that all analyses of
    /// the same graph that need exactly these ranks share one computation. As the snapshot is
    /// immutable, the cached ranks always match the graph. They are computed only once, even with
    /// concurrent callers (which wait for the first one). An error is cached as well and returned
    /// to every caller.
    pub fn entry_ranks(&self) -> Result<&FxHashMap<ResolvedVc<Box<dyn Module>>, usize>> {
        self.entry_ranks
            .get_or_init(|| {
                self.reverse_postorder_ranks(self.all_chunk_group_entry_modules())
                    .map_err(SharedError::new)
            })
            .as_ref()
            .map_err(|err| err.clone().into())
    }

    /// Traverses all reachable nodes and also continue revisiting them as long the visitor returns
    /// GraphTraversalAction::Continue. The visitor is responsible for the runtime complexity and
    /// eventual termination of the traversal. This corresponds to computing a fixed point state for
    /// the graph.
    ///
    /// Nodes are (re)visited according to the returned priority of the node, prioritizing high
    /// values. This priority is intended to be used a heuristic to reduce the number of
    /// retraversals. [`ModuleGraphSnapshot::entry_ranks`] computes a priority that
    /// avoids retraversals for all modules not in or after a cycle.
    ///
    /// * `entries` - The entry modules to start the traversal from
    /// * `state` - The state to be passed to the callbacks
    /// * `visit` - Called for a specific edge
    ///    - Receives: (originating &SingleModuleGraphNode, edge &ChunkingType), target
    ///      &SingleModuleGraphNode, state &S
    ///    - Return [GraphTraversalAction]s to control the traversal
    /// * `priority` - Called for before visiting the children of a node to determine its priority.
    ///    - Receives: target &SingleModuleGraphNode, state &S
    ///    - Return a priority value for the node
    ///
    /// Returns the number of node visits (i.e. higher than the node count if there are
    /// retraversals).
    pub fn traverse_edges_fixed_point_with_priority<'graph, S, P: Ord>(
        &'graph self,
        entries: impl IntoIterator<Item = (ResolvedVc<Box<dyn Module>>, P)>,
        state: &mut S,
        mut visit: impl FnMut(
            Option<(ResolvedVc<Box<dyn Module>>, &'graph RefData, GraphEdgeIndex)>,
            ResolvedVc<Box<dyn Module>>,
            GraphNodeIndex,
            &mut S,
        ) -> Result<GraphTraversalAction>,
        priority: impl Fn(ResolvedVc<Box<dyn Module>>, &mut S) -> Result<P>,
    ) -> Result<usize> {
        if self.skip_visited_module_children {
            panic!(
                "traverse_edges_fixed_point_with_priority musn't be called on individual graphs"
            );
        }

        let mut visit_order = 0usize;
        let mut order = || {
            let order = visit_order;
            visit_order += 1;
            order
        };
        #[derive(PartialEq, Eq)]
        struct NodeWithPriority<T: Ord> {
            node: GraphNodeIndex,
            priority: T,
            visit_order: usize,
        }
        impl<T: Ord> PartialOrd for NodeWithPriority<T> {
            fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
                Some(self.cmp(other))
            }
        }
        impl<T: Ord> Ord for NodeWithPriority<T> {
            fn cmp(&self, other: &Self) -> std::cmp::Ordering {
                // BinaryHeap prioritizes high values

                self.priority
                    .cmp(&other.priority)
                    // Use visit_order, so when there are ties we prioritize earlier discovered
                    // nodes, reverting to a BFS in the the case where all priorities are equal
                    .then(self.visit_order.cmp(&other.visit_order))
            }
        }

        let mut queue_set = FxHashSet::default();
        let mut queue = BinaryHeap::new();
        for (m, priority) in entries {
            let node = self.get_entry(m)?;
            // Entries are tracked in `queue_set` like any other queued node, so that an entry
            // that is also reachable from another entry isn't queued (and visited) twice, and
            // duplicate entries are ignored.
            if queue_set.insert(node) {
                queue.push(NodeWithPriority {
                    node,
                    priority,
                    visit_order: order(),
                });
            }
        }

        for entry_node in &queue {
            visit(
                None,
                self.get_node(entry_node.node)?.module(),
                entry_node.node,
                state,
            )?;
        }

        let mut visit_count = 0usize;
        while let Some(NodeWithPriority { node, .. }) = queue.pop() {
            queue_set.remove(&node);
            let node_weight = self.get_node(node)?;
            let node = node_weight.target_idx(Direction::Outgoing).unwrap_or(node);

            visit_count += 1;

            for (edge, succ) in
                self.iter_graphs_neighbors_rev(node, Direction::Outgoing, false, false)
            {
                let succ_weight = self.get_node(succ)?;

                let action = visit(
                    Some((node_weight.module(), self.get_edge(edge)?, edge)),
                    succ_weight.module(),
                    succ,
                    state,
                )?;

                let succ = succ_weight.target_idx(Direction::Outgoing).unwrap_or(succ);
                if action == GraphTraversalAction::Continue && queue_set.insert(succ) {
                    queue.push(NodeWithPriority {
                        node: succ,
                        priority: priority(succ_weight.module(), state)?,
                        visit_order: order(),
                    });
                }
            }
        }

        Ok(visit_count)
    }

    /// Iterates all reachable modules in the graph, ignoring unused and traced references.
    pub fn iter_reachable_modules(
        &self,
    ) -> Result<impl Iterator<Item = ResolvedVc<Box<dyn Module>>>> {
        Ok(self.iter_reachable_nodes()?.filter_map(|(_, n)| match n {
            SingleModuleGraphNode::Module(m) => Some(*m),
            SingleModuleGraphNode::VisitedModule { .. } => None,
        }))
    }

    /// Iterates all reachable nodes in the graph, ignoring unused and traced references.
    /// This includes VisitedModule nodes (which means that some modules are returned twice).
    pub fn iter_reachable_nodes<'a>(
        &'a self,
    ) -> Result<impl Iterator<Item = (GraphNodeIndex, &'a SingleModuleGraphNode)> + 'a> {
        ModuleGraphSnapshotNodeIterator::new(self)
    }
}

struct ModuleGraphSnapshotNodeIterator<'a> {
    graph: &'a ModuleGraphSnapshot,
    visited: FxHashSet<GraphNodeIndex>,
    visit_queue: VecDeque<GraphNodeIndex>,
}

impl<'a> ModuleGraphSnapshotNodeIterator<'a> {
    fn new(graph: &'a ModuleGraphSnapshot) -> Result<Self> {
        let entries = graph
            .graphs
            .iter()
            .flat_map(|g| g.chunk_group_modules())
            .map(|e| graph.get_entry(e))
            .collect::<Result<VecDeque<_>>>()?;

        Ok(Self {
            graph,
            visited: FxHashSet::default(),
            visit_queue: entries,
        })
    }
}
impl<'a> Iterator for ModuleGraphSnapshotNodeIterator<'a> {
    type Item = (GraphNodeIndex, &'a SingleModuleGraphNode);

    fn next(&mut self) -> Option<Self::Item> {
        while let Some(node_idx) = self.visit_queue.pop_front() {
            if self.visited.insert(node_idx) {
                let node_weight = self.graph.get_node(node_idx).unwrap();
                if self
                    .graph
                    .should_visit_node(node_weight, Direction::Outgoing)
                {
                    let node = node_weight
                        .target_idx(Direction::Outgoing)
                        .unwrap_or(node_idx);
                    self.visit_queue.extend(
                        self.graph
                            .iter_graphs_neighbors_rev(node, Direction::Outgoing, false, false)
                            .map(|(_, succ)| succ)
                            .filter(|succ| !self.visited.contains(succ)),
                    );
                }
                return Some((node_idx, node_weight));
            }
        }
        None
    }
}
impl FusedIterator for ModuleGraphSnapshotNodeIterator<'_> {}

#[turbo_tasks::value_impl]
impl SingleModuleGraph {
    #[turbo_tasks::function(operation)]
    pub async fn new_with_entry(
        entry: ChunkGroupEntry,
        options: ModuleGraphOptions,
    ) -> Result<Vc<Self>> {
        SingleModuleGraph::new_inner(
            &GraphEntries::from_chunk_groups(vec![entry]),
            &Default::default(),
            options,
        )
        .await
    }

    #[turbo_tasks::function(operation)]
    pub async fn new_with_entries(
        entries: ResolvedVc<GraphEntries>,
        options: ModuleGraphOptions,
    ) -> Result<Vc<Self>> {
        SingleModuleGraph::new_inner(&*entries.await?, &Default::default(), options).await
    }

    #[turbo_tasks::function(operation)]
    pub async fn new_with_entries_visited(
        entries: ResolvedVc<GraphEntries>,
        visited_modules: OperationVc<VisitedModules>,
        options: ModuleGraphOptions,
    ) -> Result<Vc<Self>> {
        SingleModuleGraph::new_inner(
            &*entries.await?,
            &visited_modules.connect().await?.modules,
            options,
        )
        .await
    }

    #[turbo_tasks::function(operation)]
    pub async fn new_with_entries_visited_intern(
        // This must not be a Vc<Vec<_>> to ensure layout segment optimization hits the cache
        entries: GraphEntries,
        visited_modules: OperationVc<VisitedModules>,
        options: ModuleGraphOptions,
    ) -> Result<Vc<Self>> {
        SingleModuleGraph::new_inner(&entries, &visited_modules.connect().await?.modules, options)
            .await
    }

    #[turbo_tasks::function]
    pub async fn module_count(&self) -> Vc<u64> {
        Vc::cell(self.number_of_modules as u64)
    }

    #[turbo_tasks::function]
    pub async fn edge_count(&self) -> Vc<u64> {
        Vc::cell(self.graph.edge_count() as u64)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, NonLocalValue)]
pub enum SingleModuleGraphNode {
    Module(ResolvedVc<Box<dyn Module>>),
    // Models a module that is referenced but has already been visited by an earlier graph.
    VisitedModule {
        idx: GraphNodeIndex,
        module: ResolvedVc<Box<dyn Module>>,
    },
}
#[cfg(test)]
mod size_test {
    use crate::module_graph::SingleModuleGraphNode;

    /// Guards the per-module node size — there is one of these per module in the graph, so growth
    /// here is multiplied across the whole app. Per-module data belongs in the
    /// `SingleModuleGraph` columns instead.
    #[test]
    pub fn test_size() {
        assert_eq!(16, size_of::<SingleModuleGraphNode>());
    }
}

impl SingleModuleGraphNode {
    pub fn module(&self) -> ResolvedVc<Box<dyn Module>> {
        match self {
            SingleModuleGraphNode::Module(module) => *module,
            SingleModuleGraphNode::VisitedModule { module, .. } => *module,
        }
    }

    pub fn target_idx(&self, direction: Direction) -> Option<GraphNodeIndex> {
        match self {
            SingleModuleGraphNode::VisitedModule { idx, .. } => match direction {
                Direction::Outgoing => Some(*idx),
                Direction::Incoming => None,
            },
            SingleModuleGraphNode::Module(_) => None,
        }
    }
}

#[derive(PartialEq, Eq, Debug)]
pub enum GraphTraversalAction {
    /// Continue visiting children
    Continue,
    /// Skip the immediate children, but visit the node in postorder
    Skip,
    /// Skip the immediate children and the node in postorder
    Exclude,
}

// These nodes are created while walking the Turbopack modules references, and are used to then
// afterwards build the SingleModuleGraph.
#[derive(Clone)]
enum SingleModuleGraphBuilderNode {
    /// A regular module
    Module {
        module: ResolvedVc<Box<dyn Module>>,
        /// The module's `ident().to_string()`, read (untracked) only when `emit_spans` so [`span`]
        /// can use it as the span name synchronously. Transient (never reaches the graph node) and
        /// excluded from `Hash`/`Eq`.
        ///
        /// [`span`]: SingleModuleGraphBuilder::span
        span_name: Option<ReadRef<RcStr>>,
        /// whether this module is a tracing context
        is_traced: bool,
    },
    /// A reference to a module that is already listed in visited_modules
    VisitedModule {
        module: ResolvedVc<Box<dyn Module>>,
        idx: GraphNodeIndex,
    },
}

// `Hash`/`Eq` are implemented manually over the identity-determining fields only (`module` +
// `is_traced` / `idx`), deliberately excluding `ident`. This node is the `AdjacencyMap` visit dedup
// key; `ident` is fully determined by `module`, so including it would only waste cycles hashing a
// full `AssetIdent` per insert.
impl PartialEq for SingleModuleGraphBuilderNode {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (
                SingleModuleGraphBuilderNode::Module {
                    module: l_module,
                    is_traced: l_is_traced,
                    ..
                },
                SingleModuleGraphBuilderNode::Module {
                    module: r_module,
                    is_traced: r_is_traced,
                    ..
                },
            ) => l_module == r_module && l_is_traced == r_is_traced,
            (
                SingleModuleGraphBuilderNode::VisitedModule {
                    module: l_module,
                    idx: l_idx,
                },
                SingleModuleGraphBuilderNode::VisitedModule {
                    module: r_module,
                    idx: r_idx,
                },
            ) => l_module == r_module && l_idx == r_idx,
            _ => false,
        }
    }
}
impl Eq for SingleModuleGraphBuilderNode {}
impl Hash for SingleModuleGraphBuilderNode {
    fn hash<H: Hasher>(&self, state: &mut H) {
        core::mem::discriminant(self).hash(state);
        match self {
            SingleModuleGraphBuilderNode::Module {
                module, is_traced, ..
            } => {
                module.hash(state);
                is_traced.hash(state);
            }
            SingleModuleGraphBuilderNode::VisitedModule { module, idx } => {
                module.hash(state);
                idx.hash(state);
            }
        }
    }
}

/// Reads a node's entry from a per-module column of [`SingleModuleGraph`]: `None` for a
/// `VisitedModule` node, which sits past the end of every column. `bail!`s with `missing` when the
/// graph was built without collecting the column.
fn node_column<T: Copy>(
    column: &Option<Vec<T>>,
    node: GraphNodeIndex,
    missing: &'static str,
) -> Result<Option<T>> {
    Ok(column
        .as_ref()
        .context(missing)?
        .get(node.node_idx.index())
        .copied())
}

/// Appends to a per-module column of [`SingleModuleGraph`] if the graph collects it.
fn push_collected<T>(column: &mut Option<Vec<T>>, value: Option<T>) {
    if let (Some(column), Some(value)) = (column, value) {
        column.push(value);
    }
}

/// The eagerly-resolved per-module data, stored in the per-module columns of [`SingleModuleGraph`].
struct ModuleGraphNodeData {
    ident: ResolvedVc<AssetIdent>,
    ident_string: Option<ResolvedVc<RcStr>>,
    is_self_async: ResolvedVc<bool>,
    side_effects: Option<ResolvedVc<ModuleSideEffects>>,
    is_mergeable: Option<ResolvedVc<bool>>,
}

/// Resolves a module's graph-node data. Each `to_resolved()` resolves the pointer chain (executing
/// the producing task, without reading the cell content).
///
/// This is deliberately a plain `async fn` rather than a `#[turbo_tasks::function]`: the producing
/// tasks become children of the graph-construction task instead of a new task per module. On a
/// large app the extra edges added little to the construction task's batched connect, while a task
/// per module costs a creation, an execution and a connect of its own.
///
/// All calls are issued before the first `.await`: calling a turbo-tasks function schedules its
/// task, so they execute concurrently rather than one after another.
async fn module_graph_node_data(
    module: ResolvedVc<Box<dyn Module>>,
    ModuleGraphOptions {
        include_ident_strings,
        include_side_effects,
        include_mergeable,
        ..
    }: ModuleGraphOptions,
) -> Result<ModuleGraphNodeData> {
    // Always collected: idents have many consumers (NFT, feature usage, module-id strategy, import
    // tracer).
    let ident = module.ident();
    // Always collected: `async_module_info()` runs during chunking for every graph. Cheap to
    // resolve (trait default `Vc::cell(false)`; ecma reads already-cached `references()`).
    let is_self_async = module.is_self_async();
    let side_effects = include_side_effects.then(|| module.side_effects());
    // When collecting mergeability, store `Some` for *every* module so that `None` at the node
    // level unambiguously means "graph not built with `include_mergeable`". Types that implement
    // `MergeableModule` get their real `is_mergeable()`; others get a resolved `false` (the
    // interned `false` cell, so this is cheap and deduped).
    let is_mergeable = include_mergeable.then(|| {
        match ResolvedVc::try_downcast::<Box<dyn MergeableModule>>(module) {
            Some(mergeable) => mergeable.is_mergeable(),
            None => Vc::<bool>::default(),
        }
    });

    let ident = ident.to_resolved().await?;
    Ok(ModuleGraphNodeData {
        ident,
        // Only the module-id strategy needs the stringified ident, and only on the graphs that set
        // this bit. `ident_string()` is real work (recursive stringify), so it's gated.
        ident_string: if include_ident_strings {
            Some(ident.to_string().to_resolved().await?)
        } else {
            None
        },
        is_self_async: is_self_async.to_resolved().await?,
        side_effects: match side_effects {
            Some(side_effects) => Some(side_effects.to_resolved().await?),
            None => None,
        },
        is_mergeable: match is_mergeable {
            Some(is_mergeable) => Some(is_mergeable.to_resolved().await?),
            None => None,
        },
    })
}

impl SingleModuleGraphBuilderNode {
    fn module(&self) -> ResolvedVc<Box<dyn Module>> {
        match self {
            SingleModuleGraphBuilderNode::Module { module, .. } => *module,
            SingleModuleGraphBuilderNode::VisitedModule { module, .. } => *module,
        }
    }

    async fn new_module(
        emit_spans: bool,
        module: ResolvedVc<Box<dyn Module>>,
        is_traced: bool,
    ) -> Result<Self> {
        Ok(Self::Module {
            module,
            // The span name needs the ident string synchronously. Read it (untracked — its value is
            // non-load-bearing for correctness) only when spans are enabled. Stays on the builder
            // node; never reaches the graph node.
            span_name: if emit_spans {
                // INVALIDATION: This ident is only used for tracing
                Some(module.ident_string().untracked().await?)
            } else {
                None
            },
            is_traced,
        })
    }
    fn new_visited_module(module: ResolvedVc<Box<dyn Module>>, idx: GraphNodeIndex) -> Self {
        Self::VisitedModule { module, idx }
    }
}

struct SingleModuleGraphBuilder<'a> {
    visited_modules: &'a FxHashMap<ResolvedVc<Box<dyn Module>>, GraphNodeIndex>,

    /// Filled by `edges()`, which the traversal calls once per unique module, so each module's
    /// node data is resolved exactly once and concurrently with the traversal.
    node_data: &'a Mutex<FxHashMap<ResolvedVc<Box<dyn Module>>, ModuleGraphNodeData>>,

    emit_spans: bool,

    options: ModuleGraphOptions,
}
impl Visit<SingleModuleGraphBuilderNode, RefData> for SingleModuleGraphBuilder<'_> {
    type EdgesIntoIter = Vec<(SingleModuleGraphBuilderNode, RefData)>;
    type EdgesFuture = impl Future<Output = Result<Self::EdgesIntoIter>>;

    fn visit(
        &mut self,
        node: &SingleModuleGraphBuilderNode,
        _edge: Option<&RefData>,
    ) -> VisitControlFlow {
        match node {
            SingleModuleGraphBuilderNode::Module { .. } => VisitControlFlow::Continue,
            // Module was already visited previously
            SingleModuleGraphBuilderNode::VisitedModule { .. } => VisitControlFlow::Skip,
        }
    }

    fn edges(&mut self, node: &SingleModuleGraphBuilderNode) -> Self::EdgesFuture {
        // Destructure beforehand to not have to clone the whole node when entering the async block
        let &SingleModuleGraphBuilderNode::Module {
            module, is_traced, ..
        } = node
        else {
            // These are always skipped in `visit()`
            unreachable!()
        };
        let visited_modules = self.visited_modules;
        let node_data = self.node_data;
        let emit_spans = self.emit_spans;
        let options = self.options;
        let ModuleGraphOptions {
            include_traced,
            include_binding_usage,
            force_activated,
            ..
        } = options;
        async move {
            // Issued before resolving the node data so both run concurrently.
            let refs_cell = if !is_traced {
                primary_chunkable_referenced_modules(
                    *module,
                    include_traced,
                    include_binding_usage,
                    force_activated,
                )
            } else {
                // Currently we don't care about the binding usage of traced references
                referenced_modules_and_affecting_sources(*module, false)
            };
            let data = module_graph_node_data(module, options).await?;
            node_data.lock().unwrap().insert(module, data);
            let refs = match refs_cell.await {
                Ok(refs) => refs,
                Err(e) => {
                    return Err(e.context(module.ident_string().await?));
                }
            };

            refs.iter()
                .flat_map(|(reference, resolved)| {
                    resolved.modules.iter().map(|m| {
                        (
                            *reference,
                            resolved.chunking_type.clone(),
                            resolved.binding_usage.clone(),
                            *m,
                        )
                    })
                })
                .filter(|(_, ty, _, _)| {
                    // Ignore non-entry traced reference if not already in tracing mode.
                    //
                    // ChunkingType::Traced{TracedMode::Entry}
                    // ==> target is always traced
                    // ChunkingType::Traced{TracedMode::Transitive}
                    // ==> target only traced if parent is traced
                    // ChunkingType::*
                    // ==> target only traced if parent is traced
                    !matches!(
                        ty,
                        ChunkingType::Traced {
                            mode: TracedMode::Transitive
                        }
                    ) || is_traced
                })
                .map(async |(reference, ty, binding_usage, target)| {
                    let to = if let Some(idx) = visited_modules.get(&target) {
                        SingleModuleGraphBuilderNode::new_visited_module(target, *idx)
                    } else {
                        SingleModuleGraphBuilderNode::new_module(
                            emit_spans,
                            target,
                            is_traced || ty.is_traced(),
                        )
                        .await?
                    };
                    Ok((
                        to,
                        RefData {
                            chunking_type: ty,
                            binding_usage,
                            reference,
                        },
                    ))
                })
                .try_join()
                .await
        }
    }

    fn span(
        &mut self,
        node: &SingleModuleGraphBuilderNode,
        edge: Option<&RefData>,
    ) -> tracing::Span {
        if !self.emit_spans {
            return Span::none();
        }

        let mut span = match node {
            SingleModuleGraphBuilderNode::Module {
                span_name: Some(span_name),
                ..
            } => {
                // Use the precomputed `ident().to_string()` (read untracked in `new_module`).
                // `span_name` is populated whenever `emit_spans`, so this arm is taken for every
                // `Module` node here.
                tracing::info_span!("module", name = display(span_name))
            }
            SingleModuleGraphBuilderNode::Module {
                span_name: None, ..
            } => {
                tracing::info_span!("module")
            }
            SingleModuleGraphBuilderNode::VisitedModule { .. } => {
                tracing::info_span!("visited module")
            }
        };

        if let Some(edge) = edge {
            match &edge.chunking_type {
                ChunkingType::Parallel {
                    inherit_async: _,
                    hoisted: _,
                } => {}
                ChunkingType::Traced { .. } => {
                    let _span = span.entered();
                    span = tracing::info_span!("traced reference");
                }
                ChunkingType::Async => {
                    let _span = span.entered();
                    span = tracing::info_span!("async reference");
                }
                ChunkingType::PerEntry => {
                    let _span = span.entered();
                    span = tracing::info_span!("per-entry reference");
                }
                ChunkingType::Emitted { namespace, .. } => {
                    let _span = span.entered();
                    span = tracing::info_span!("emitted reference", namespace = debug(&namespace));
                }
                ChunkingType::Collected { namespace, .. } => {
                    let _span = span.entered();
                    span =
                        tracing::info_span!("collected reference", namespace = debug(&namespace));
                }
                ChunkingType::Worker { ty } => {
                    let _span = span.entered();
                    span = tracing::info_span!("worker reference", ty = debug(&ty));
                }
                ChunkingType::Isolated { _ty: ty, merge_tag } => {
                    let _span = span.entered();
                    span = tracing::info_span!(
                        "isolated reference",
                        ty = debug(&ty),
                        merge_tag = debug(&merge_tag)
                    );
                }
                ChunkingType::Shared {
                    inherit_async: _,
                    merge_tag,
                } => {
                    let _span = span.entered();
                    span = tracing::info_span!("shared reference", merge_tag = debug(&merge_tag));
                }
            };
        }

        span
    }
}

#[cfg(test)]
pub mod tests {
    use anyhow::Result;
    use rustc_hash::FxHashMap;
    use turbo_bitset::Bitset;
    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::{
        ReadRef, ResolvedVc, State, TryFlatJoinIterExt, TryJoinIterExt, ValueToString, Vc,
    };
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{FileSystem, FileSystemPath, VirtualFileSystem};

    use super::*;
    use crate::{
        asset::{Asset, AssetContent},
        chunk::{
            ChunkItem, ChunkableModule,
            availability_info::AvailabilityInfo,
            available_chunk_groups::{AvailableChunkGroups, available_chunk_group_indices},
        },
        emit_collect::CollectingModule,
        ident::AssetIdent,
        issue::{CollectibleIssuesExt, IssueSeverity},
        module::{ActivatableModule, Module, ModuleSideEffects, Modules},
        module_graph::{
            chunk_group_info::{
                AsyncLoaderRelevantChunkGroups, AsyncLoaderRelevantChunkGroupsMap, ChunkGroup,
                ChunkGroupKey, ChunkGroupKind, EntryHeuristics, chunk_group_at,
            },
            module_batch::{ModuleBatchGroup, ModuleOrBatch},
        },
        reference::{ModuleReference, ModuleReferences},
        resolve::ModuleResolveResult,
    };

    #[turbo_tasks::value(shared)]
    struct ImportTraceTestResult {
        has_entry: bool,
        traces: Vec<Vec<RcStr>>,
        missing_traces: Vec<Vec<RcStr>>,
    }

    #[turbo_tasks::function(operation, root)]
    async fn import_trace_test_operation(rootless: bool) -> Result<Vc<ImportTraceTestResult>> {
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let repo = TestRepo::new(
            &root,
            [
                ("entry.js", vec!["dependency.js"]),
                ("dependency.js", vec!["entry.js"]),
            ],
        );
        let entry = Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join("entry.js")?, repo))
            .to_resolved()
            .await?;
        let graph = SingleModuleGraph::new_with_entries(
            GraphEntries::resolved_cell(GraphEntries::new(
                vec![ChunkGroupEntry::Entry {
                    modules: vec![entry],
                    heuristics: EntryHeuristics::default(),
                }],
                vec![],
            )),
            ModuleGraphOptions::default(),
        )
        .connect()
        .to_resolved()
        .await?;
        let graph = if rootless {
            // Initialize the source graph's cache before cloning to ensure clones reset derived
            // state instead of retaining entry indices that could become stale after modification.
            let _ = graph.await?.entry_nodes();
            let mut graph = (*graph.await?).clone();
            graph.entries = GraphEntries::default();
            graph.resolved_cell()
        } else {
            graph
        };

        let has_entry = graph.await?.has_entry_module(entry);
        let tracer = ModuleGraphImportTracer::new(*graph);
        let traces = tracer
            .get_traces(root.join("dependency.js")?)
            .await?
            .0
            .iter()
            .map(|trace| trace.iter().map(|ident| ident.path.path.clone()).collect())
            .collect();
        let missing_traces = tracer
            .get_traces(root.join("missing.js")?)
            .await?
            .0
            .iter()
            .map(|trace| trace.iter().map(|ident| ident.path.path.clone()).collect())
            .collect();

        Ok(ImportTraceTestResult {
            has_entry,
            traces,
            missing_traces,
        }
        .cell())
    }

    #[turbo_tasks::value(shared)]
    struct ImportTraceIssues {
        issues: Vec<(IssueSeverity, RcStr)>,
    }

    #[turbo_tasks::function(operation, root)]
    async fn import_trace_issues_operation(
        trace_operation: OperationVc<ImportTraceTestResult>,
    ) -> Result<Vc<ImportTraceIssues>> {
        // Collectibles are only stable after a strongly consistent read of their source.
        let _ = trace_operation.read_strongly_consistent().await?;
        let issues = trace_operation
            .peek_issues()
            .iter()
            .map(async |issue| {
                let issue = issue.into_trait_ref().await?;
                Ok((
                    issue.severity(),
                    issue.title().await?.to_unstyled_string().into(),
                ))
            })
            .try_join()
            .await?;
        Ok(ImportTraceIssues { issues }.cell())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_import_trace_uses_explicit_entry_as_cycle_root() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            let result = import_trace_test_operation(false)
                .read_strongly_consistent()
                .await?;
            assert!(result.has_entry);
            assert_eq!(
                result.traces,
                vec![vec![rcstr!("dependency.js"), rcstr!("entry.js")]]
            );
            assert!(result.missing_traces.is_empty());
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_cloned_rootless_import_trace_resets_cache_and_emits_bug_issue() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            let trace_operation = import_trace_test_operation(true);
            let result = trace_operation.read_strongly_consistent().await?;
            assert!(!result.has_entry);
            assert_eq!(result.traces, vec![vec![rcstr!("dependency.js")]]);
            assert!(result.missing_traces.is_empty());

            let issues = import_trace_issues_operation(trace_operation)
                .read_strongly_consistent()
                .await?;
            assert_eq!(
                issues.issues,
                vec![(
                    IssueSeverity::Bug,
                    rcstr!("Module graph is missing an entry point")
                )]
            );
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_traverse_dfs_from_entries_diamond() {
        run_graph_test(
            vec![rcstr!("a.js")],
            {
                let mut deps = FxHashMap::default();
                // A classic diamond dependency on d
                deps.insert(rcstr!("a.js"), vec![rcstr!("b.js"), rcstr!("c.js")]);
                deps.insert(rcstr!("b.js"), vec![rcstr!("d.js")]);
                deps.insert(rcstr!("c.js"), vec![rcstr!("d.js")]);
                deps
            },
            |graph, entry_modules, module_to_name| {
                let mut preorder_visits = Vec::new();
                let mut postorder_visits = Vec::new();

                graph.traverse_edges_dfs(
                    entry_modules,
                    &mut (),
                    |parent, target, _| {
                        preorder_visits.push((
                            parent.map(|(node, _)| module_to_name.get(&node).unwrap().clone()),
                            module_to_name.get(&target).unwrap().clone(),
                        ));
                        Ok(GraphTraversalAction::Continue)
                    },
                    |parent, target, _| {
                        postorder_visits.push((
                            parent.map(|(node, _)| module_to_name.get(&node).unwrap().clone()),
                            module_to_name.get(&target).unwrap().clone(),
                        ));
                        Ok(())
                    },
                    false,
                    false,
                )?;
                assert_eq!(
                    vec![
                        (None, rcstr!("a.js")),
                        (Some(rcstr!("a.js")), rcstr!("b.js")),
                        (Some(rcstr!("b.js")), rcstr!("d.js")),
                        (Some(rcstr!("a.js")), rcstr!("c.js")),
                        (Some(rcstr!("c.js")), rcstr!("d.js"))
                    ],
                    preorder_visits
                );
                assert_eq!(
                    vec![
                        (Some(rcstr!("b.js")), rcstr!("d.js")),
                        (Some(rcstr!("a.js")), rcstr!("b.js")),
                        (Some(rcstr!("c.js")), rcstr!("d.js")),
                        (Some(rcstr!("a.js")), rcstr!("c.js")),
                        (None, rcstr!("a.js"))
                    ],
                    postorder_visits
                );
                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_traverse_dfs_from_entries_cycle() {
        run_graph_test(
            vec![rcstr!("a.js")],
            {
                let mut deps = FxHashMap::default();
                // A cycle of length 3
                deps.insert(rcstr!("a.js"), vec![rcstr!("b.js")]);
                deps.insert(rcstr!("b.js"), vec![rcstr!("c.js")]);
                deps.insert(rcstr!("c.js"), vec![rcstr!("a.js")]);
                deps
            },
            |graph, entry_modules, module_to_name| {
                let mut preorder_visits = Vec::new();
                let mut postorder_visits = Vec::new();

                graph.traverse_edges_dfs(
                    entry_modules,
                    &mut (),
                    |parent, target, _| {
                        preorder_visits.push((
                            parent.map(|(node, _)| module_to_name.get(&node).unwrap().clone()),
                            module_to_name.get(&target).unwrap().clone(),
                        ));
                        Ok(GraphTraversalAction::Continue)
                    },
                    |parent, target, _| {
                        postorder_visits.push((
                            parent.map(|(node, _)| module_to_name.get(&node).unwrap().clone()),
                            module_to_name.get(&target).unwrap().clone(),
                        ));
                        Ok(())
                    },
                    false,
                    false,
                )?;
                assert_eq!(
                    vec![
                        (None, rcstr!("a.js")),
                        (Some(rcstr!("a.js")), rcstr!("b.js")),
                        (Some(rcstr!("b.js")), rcstr!("c.js")),
                        (Some(rcstr!("c.js")), rcstr!("a.js")),
                    ],
                    preorder_visits
                );
                assert_eq!(
                    vec![
                        (Some(rcstr!("c.js")), rcstr!("a.js")),
                        (Some(rcstr!("b.js")), rcstr!("c.js")),
                        (Some(rcstr!("a.js")), rcstr!("b.js")),
                        (None, rcstr!("a.js"))
                    ],
                    postorder_visits
                );
                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_traverse_edges_fixed_point_with_priority_cycle() {
        run_graph_test(
            vec![rcstr!("a.js")],
            {
                let mut deps = FxHashMap::default();
                // A cycle of length 3
                deps.insert(rcstr!("a.js"), vec![rcstr!("b.js")]);
                deps.insert(rcstr!("b.js"), vec![rcstr!("c.js")]);
                deps.insert(rcstr!("c.js"), vec![rcstr!("a.js")]);
                deps
            },
            |graph, entry_modules, module_to_name| {
                let mut visits = Vec::new();
                let mut count = 0;

                graph.traverse_edges_fixed_point_with_priority(
                    entry_modules.into_iter().map(|m| (m, 0)),
                    &mut (),
                    |parent, target, _, _| {
                        visits.push((
                            parent.map(|(node, _, _)| module_to_name.get(&node).unwrap().clone()),
                            module_to_name.get(&target).unwrap().clone(),
                        ));
                        count += 1;

                        // We are a cycle so we need to break the loop eventually
                        Ok(if count < 6 {
                            GraphTraversalAction::Continue
                        } else {
                            GraphTraversalAction::Skip
                        })
                    },
                    |_, _| Ok(0),
                )?;
                assert_eq!(
                    vec![
                        (None, rcstr!("a.js")),
                        (Some(rcstr!("a.js")), rcstr!("b.js")),
                        (Some(rcstr!("b.js")), rcstr!("c.js")),
                        (Some(rcstr!("c.js")), rcstr!("a.js")),
                        // we start following the cycle again
                        (Some(rcstr!("a.js")), rcstr!("b.js")),
                        (Some(rcstr!("b.js")), rcstr!("c.js")),
                    ],
                    visits
                );

                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_traverse_edges_fixed_point_no_priority_is_bfs() {
        run_graph_test(
            vec![rcstr!("a.js")],
            {
                let mut deps = FxHashMap::default();
                // a simple triangle
                //        a
                //      b   c
                //   d    e    f
                deps.insert(rcstr!("a.js"), vec![rcstr!("b.js"), rcstr!("c.js")]);
                deps.insert(rcstr!("b.js"), vec![rcstr!("d.js"), rcstr!("e.js")]);
                deps.insert(rcstr!("c.js"), vec![rcstr!("e.js"), rcstr!("f.js")]);
                deps
            },
            |graph, entry_modules, module_to_name| {
                let mut visits = Vec::new();
                let mut count = 0;

                graph.traverse_edges_fixed_point_with_priority(
                    entry_modules.into_iter().map(|m| (m, 0)),
                    &mut (),
                    |parent, target, _, _| {
                        visits.push((
                            parent.map(|(node, _, _)| module_to_name.get(&node).unwrap().clone()),
                            module_to_name.get(&target).unwrap().clone(),
                        ));
                        count += 1;

                        // We are a cycle so we need to break the loop eventually
                        Ok(if count < 6 {
                            GraphTraversalAction::Continue
                        } else {
                            GraphTraversalAction::Skip
                        })
                    },
                    |_, _| Ok(0),
                )?;

                assert_eq!(
                    vec![
                        (None, rcstr!("a.js")),
                        (Some(rcstr!("a.js")), rcstr!("c.js")),
                        (Some(rcstr!("a.js")), rcstr!("b.js")),
                        (Some(rcstr!("b.js")), rcstr!("e.js")),
                        (Some(rcstr!("b.js")), rcstr!("d.js")),
                        (Some(rcstr!("c.js")), rcstr!("f.js")),
                        (Some(rcstr!("c.js")), rcstr!("e.js")),
                    ],
                    visits
                );

                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_traverse_cycles() {
        run_graph_test(
            vec![rcstr!("a.js")],
            {
                let mut deps = FxHashMap::default();
                // The cycles are: (i, j, k), and (s) which a self-import
                //          a
                //      /   |    \
                //     /i   s-\   x
                //     |j   \-/
                //     \k
                deps.insert(
                    rcstr!("a.js"),
                    vec![rcstr!("i.js"), rcstr!("s.js"), rcstr!("x.js")],
                );
                deps.insert(rcstr!("i.js"), vec![rcstr!("j.js")]);
                deps.insert(rcstr!("j.js"), vec![rcstr!("k.js")]);
                deps.insert(rcstr!("k.js"), vec![rcstr!("i.js")]);
                deps.insert(rcstr!("s.js"), vec![rcstr!("s.js")]);
                deps
            },
            |graph, _, module_to_name| {
                let mut cycles = vec![];

                graph.traverse_cycles(
                    |_| true,
                    |cycle| {
                        cycles.push(
                            cycle
                                .iter()
                                .map(|n| module_to_name.get(*n).unwrap().clone())
                                .collect::<Vec<_>>(),
                        );
                        Ok(())
                    },
                )?;

                assert_eq!(
                    cycles,
                    vec![
                        vec![rcstr!("k.js"), rcstr!("j.js"), rcstr!("i.js")],
                        vec![rcstr!("s.js")]
                    ],
                );

                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_traverse_cycles_parallel_edges() {
        run_graph_test(
            vec![rcstr!("a.js")],
            {
                let mut deps = FxHashMap::default();
                // `p` references `q` twice, which forms one cycle (p, q):
                //     a
                //     |
                //     p <-\
                //    ||   |
                //     q --/
                deps.insert(rcstr!("a.js"), vec![rcstr!("p.js")]);
                deps.insert(rcstr!("p.js"), vec![rcstr!("q.js"), rcstr!("q.js")]);
                deps.insert(rcstr!("q.js"), vec![rcstr!("p.js")]);
                deps
            },
            |graph, _, module_to_name| {
                let mut cycles = vec![];

                graph.traverse_cycles(
                    |_| true,
                    |cycle| {
                        cycles.push(
                            cycle
                                .iter()
                                .map(|n| module_to_name.get(*n).unwrap().clone())
                                .collect::<Vec<_>>(),
                        );
                        Ok(())
                    },
                )?;

                assert_eq!(cycles, vec![vec![rcstr!("q.js"), rcstr!("p.js")]]);

                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reverse_edges_through_layered_graph() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::value]
            struct ReverseTraversalResults {
                forward: Vec<RcStr>,
                reverse_from_d: Vec<RcStr>,
                reverse_from_b: Vec<RcStr>,
            }

            #[turbo_tasks::function(operation, root)]
            async fn reverse_traversal_results_operation() -> Result<Vc<ReverseTraversalResults>> {
                let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
                let root = fs.root().await?;

                // a simple linear graph a -> b ->c
                // but b->c is in a parent graph and a is in the child
                let repo = TestRepo::new(
                    &root,
                    [("a.js", vec!["b.js", "d.js"]), ("b.js", vec!["c.js"])],
                );
                let make_module = |name| {
                    Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join(name).unwrap(), repo))
                        .to_resolved()
                };
                let a_module = make_module("a.js").await?;
                let b_module = make_module("b.js").await?;

                let parent_graph = SingleModuleGraph::new_with_entries(
                    GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                        modules: vec![b_module],
                        heuristics: EntryHeuristics::default(),
                    }])
                    .resolved_cell(),
                    ModuleGraphOptions::default(),
                );

                let module_graph = ModuleGraph::from_graphs(
                    vec![
                        parent_graph,
                        SingleModuleGraph::new_with_entries_visited(
                            GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                                modules: vec![a_module],
                                heuristics: EntryHeuristics::default(),
                            }])
                            .resolved_cell(),
                            VisitedModules::from_graph(parent_graph),
                            ModuleGraphOptions::default(),
                        ),
                    ],
                    None,
                )
                .connect();
                let child_graph = module_graph
                    .iter_graphs()
                    .await?
                    .get(1)
                    .unwrap()
                    .connect()
                    .await?;

                // test traversing forward from a in the child graph
                let mut visited_forward = Vec::new();
                child_graph.traverse_edges_dfs(
                    vec![a_module],
                    &mut (),
                    |_parent, child, _state_| {
                        visited_forward.push(child);
                        Ok(GraphTraversalAction::Continue)
                    },
                    |_, _, _| Ok(()),
                    false,
                    false,
                )?;
                let forward = visited_forward
                    .iter()
                    .map(|m| m.ident_string().owned())
                    .try_join()
                    .await?;

                // test traversing backwards from 'd' which is only in the child graph
                let d_module = child_graph
                    .enumerate_nodes()
                    .map(async |(_index, module)| {
                        Ok(match module {
                            crate::module_graph::SingleModuleGraphNode::Module(module) => {
                                if module.ident_string().owned().await? == "[test]/d.js" {
                                    Some(*module)
                                } else {
                                    None
                                }
                            }
                            crate::module_graph::SingleModuleGraphNode::VisitedModule {
                                ..
                            } => None,
                        })
                    })
                    .try_flat_join()
                    .await?
                    .into_iter()
                    .next()
                    .unwrap();

                async fn get_reverse_from(
                    graph: &ModuleGraphLayer,
                    module: ResolvedVc<Box<dyn Module>>,
                ) -> Result<Vec<RcStr>> {
                    let mut visited = Vec::new();
                    graph.traverse_edges_reverse_dfs(
                        vec![module],
                        &mut (),
                        |_parent, child, _state_| {
                            visited.push(child);
                            Ok(GraphTraversalAction::Continue)
                        },
                        |_, _, _| Ok(()),
                    )?;
                    visited
                        .iter()
                        .map(|m| m.ident_string().owned())
                        .try_join()
                        .await
                }

                Ok(ReverseTraversalResults {
                    forward,
                    reverse_from_d: get_reverse_from(&child_graph, d_module).await?,
                    reverse_from_b: get_reverse_from(&child_graph, b_module).await?,
                }
                .cell())
            }

            let traversal_results = reverse_traversal_results_operation()
                .read_strongly_consistent()
                .await?;

            assert_eq!(
                traversal_results.forward,
                vec![
                    rcstr!("[test]/a.js"),
                    rcstr!("[test]/b.js"),
                    rcstr!("[test]/d.js")
                ]
            );

            assert_eq!(
                traversal_results.reverse_from_d,
                vec![rcstr!("[test]/d.js"), rcstr!("[test]/a.js")]
            );

            assert_eq!(
                traversal_results.reverse_from_b,
                vec![rcstr!("[test]/b.js"), rcstr!("[test]/a.js")]
            );

            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_iter_nodes_modules_through_layered_graph() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::value]
            struct Results {
                iter_nodes: Vec<RcStr>,
                iter_modules: Vec<RcStr>,
                iter_nodes_single: Vec<Vec<RcStr>>,
                iter_modules_single: Vec<Vec<RcStr>>,
            }

            #[turbo_tasks::function(operation, root)]
            async fn reverse_traversal_results_operation() -> Result<Vc<Results>> {
                let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
                let root = fs.root().await?;

                // a simple linear graph a -> b -> c -> x -> y -> z
                // but x -> y -> z is in a parent graph

                let repo = TestRepo::new_with_chunking_types(
                    &root,
                    [
                        ("a.js", vec!["b.js"]),
                        ("b.js", vec!["c.js"]),
                        ("c.js", vec!["x.js"]),
                        ("x.js", vec!["y.js", "traced.js"]),
                        ("y.js", vec!["z.js"]),
                    ],
                    [(
                        "x.js",
                        "traced.js",
                        ChunkingType::Traced {
                            mode: TracedMode::Entry,
                        },
                    )],
                );
                let make_module = |name| {
                    Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join(name).unwrap(), repo))
                        .to_resolved()
                };
                let x_module = make_module("x.js").await?;
                let a_module = make_module("a.js").await?;

                let parent_graph = SingleModuleGraph::new_with_entries(
                    GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                        modules: vec![x_module],
                        heuristics: EntryHeuristics::default(),
                    }])
                    .resolved_cell(),
                    ModuleGraphOptions {
                        include_traced: true,
                        ..Default::default()
                    },
                );

                let module_graph = ModuleGraph::from_graphs(
                    vec![
                        parent_graph,
                        SingleModuleGraph::new_with_entries_visited(
                            GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                                modules: vec![a_module],
                                heuristics: EntryHeuristics::default(),
                            }])
                            .resolved_cell(),
                            VisitedModules::from_graph(parent_graph),
                            ModuleGraphOptions {
                                include_traced: true,
                                ..Default::default()
                            },
                        ),
                    ],
                    None,
                )
                .connect();
                let graph_layers = module_graph.iter_graphs().await?;

                Ok(Results {
                    iter_nodes: module_graph
                        .await?
                        .iter_reachable_nodes()?
                        .map(async |(_, node)| {
                            Ok(match node {
                                SingleModuleGraphNode::Module(module) => {
                                    module.ident_string().owned().await?
                                }
                                SingleModuleGraphNode::VisitedModule { module, .. } => {
                                    format!("visited {}", module.ident_string().owned().await?)
                                        .into()
                                }
                            })
                        })
                        .try_join()
                        .await?,
                    iter_modules: module_graph
                        .await?
                        .iter_reachable_modules()?
                        .map(|m| m.ident_string().owned())
                        .try_join()
                        .await?,
                    iter_nodes_single: graph_layers
                        .iter()
                        .map(async |layer| {
                            layer
                                .connect()
                                .await?
                                .iter_reachable_nodes()?
                                .map(async |(_, node)| {
                                    Ok(match node {
                                        SingleModuleGraphNode::Module(module) => {
                                            module.ident_string().owned().await?
                                        }
                                        SingleModuleGraphNode::VisitedModule { module, .. } => {
                                            format!(
                                                "visited {}",
                                                module.ident_string().owned().await?
                                            )
                                            .into()
                                        }
                                    })
                                })
                                .try_join()
                                .await
                        })
                        .try_join()
                        .await?,
                    iter_modules_single: graph_layers
                        .iter()
                        .map(async |layer| {
                            layer
                                .connect()
                                .await?
                                .iter_reachable_modules()?
                                .map(|m| m.ident_string().owned())
                                .try_join()
                                .await
                        })
                        .try_join()
                        .await?,
                }
                .cell())
            }

            let traversal_results = reverse_traversal_results_operation()
                .read_strongly_consistent()
                .await?;

            assert_eq!(
                traversal_results.iter_nodes,
                vec![
                    rcstr!("[test]/x.js"),
                    rcstr!("[test]/a.js"),
                    rcstr!("[test]/y.js"),
                    rcstr!("[test]/b.js"),
                    rcstr!("[test]/z.js"),
                    rcstr!("[test]/c.js"),
                    rcstr!("visited [test]/x.js")
                ]
            );
            assert_eq!(
                traversal_results.iter_modules,
                vec![
                    rcstr!("[test]/x.js"),
                    rcstr!("[test]/a.js"),
                    rcstr!("[test]/y.js"),
                    rcstr!("[test]/b.js"),
                    rcstr!("[test]/z.js"),
                    rcstr!("[test]/c.js")
                ]
            );
            assert_eq!(
                traversal_results.iter_nodes_single,
                vec![
                    vec![
                        rcstr!("[test]/x.js"),
                        rcstr!("[test]/y.js"),
                        rcstr!("[test]/z.js")
                    ],
                    vec![
                        rcstr!("[test]/a.js"),
                        rcstr!("[test]/b.js"),
                        rcstr!("[test]/c.js"),
                        rcstr!("visited [test]/x.js")
                    ]
                ]
            );
            assert_eq!(
                traversal_results.iter_modules_single,
                vec![
                    vec![
                        rcstr!("[test]/x.js"),
                        rcstr!("[test]/y.js"),
                        rcstr!("[test]/z.js")
                    ],
                    vec![
                        rcstr!("[test]/a.js"),
                        rcstr!("[test]/b.js"),
                        rcstr!("[test]/c.js")
                    ]
                ]
            );

            Ok(())
        })
        .await
        .unwrap();
    }

    #[turbo_tasks::value(shared)]
    struct TestRepo {
        repo: FxHashMap<FileSystemPath, Vec<FileSystemPath>>,
        chunking_types: FxHashMap<(FileSystemPath, FileSystemPath), ChunkingType>,
    }

    impl TestRepo {
        fn new(
            root: &FileSystemPath,
            dependencies: impl IntoIterator<Item = (impl AsRef<str>, Vec<impl AsRef<str>>)>,
        ) -> Vc<Self> {
            Self::new_with_chunking_types(
                root,
                dependencies,
                std::iter::empty::<(RcStr, RcStr, ChunkingType)>(),
            )
        }

        fn new_with_chunking_types(
            root: &FileSystemPath,
            dependencies: impl IntoIterator<Item = (impl AsRef<str>, Vec<impl AsRef<str>>)>,
            chunking_types: impl IntoIterator<Item = (impl AsRef<str>, impl AsRef<str>, ChunkingType)>,
        ) -> Vc<Self> {
            let chunking_types = chunking_types
                .into_iter()
                .map(|(from, to, ty)| {
                    (
                        (
                            root.join(from.as_ref()).unwrap(),
                            root.join(to.as_ref()).unwrap(),
                        ),
                        ty,
                    )
                })
                .collect::<FxHashMap<_, _>>();
            Self {
                repo: dependencies
                    .into_iter()
                    .map(|(k, v)| {
                        (
                            root.join(k.as_ref()).unwrap(),
                            v.iter().map(|f| root.join(f.as_ref()).unwrap()).collect(),
                        )
                    })
                    .collect(),
                chunking_types,
            }
            .cell()
        }
    }

    #[turbo_tasks::value]
    struct MockModule {
        path: FileSystemPath,
        repo: ResolvedVc<TestRepo>,
    }
    #[turbo_tasks::value_impl]
    impl MockModule {
        #[turbo_tasks::function]
        fn new(path: FileSystemPath, repo: ResolvedVc<TestRepo>) -> Vc<Self> {
            Self { path, repo }.cell()
        }
    }

    #[turbo_tasks::value_impl]
    impl Asset for MockModule {
        #[turbo_tasks::function]
        fn content(&self) -> Vc<AssetContent> {
            panic!("MockModule::content shouldn't be called")
        }
    }

    #[turbo_tasks::value_impl]
    impl Module for MockModule {
        #[turbo_tasks::function]
        fn ident(&self) -> Vc<AssetIdent> {
            AssetIdent::from_path(self.path.clone()).into_vc()
        }

        #[turbo_tasks::function]
        fn source(&self) -> Vc<crate::source::OptionSource> {
            Vc::cell(None)
        }

        #[turbo_tasks::function]
        async fn references(&self) -> Result<Vc<ModuleReferences>> {
            let repo = self.repo.await?;
            let references = match repo.repo.get(&self.path) {
                Some(deps) => {
                    deps.iter()
                        .map(async |p| {
                            Vc::upcast::<Box<dyn ModuleReference>>(MockModuleReference::new(
                                mock_module(p.clone(), *self.repo).to_resolved().await?,
                                rcstr!("normal-dep"),
                                repo.chunking_types
                                    .get(&(self.path.clone(), p.clone()))
                                    .cloned()
                                    .unwrap_or(ChunkingType::Parallel {
                                        inherit_async: true,
                                        hoisted: false,
                                    }),
                            ))
                            .to_resolved()
                            .await
                        })
                        .try_join()
                        .await?
                }
                None => vec![],
            };

            Ok(Vc::cell(references))
        }
        #[turbo_tasks::function]
        fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
            ModuleSideEffects::SideEffectful.cell()
        }
    }

    /// Creates the mock module for `path`. Files named `collect*.js` become collecting modules
    /// (namespace `ns`), files named `proxy*.js` activatable modules, files named `chunk*.js`
    /// chunkable modules, everything else a plain [`MockModule`].
    fn mock_module(path: FileSystemPath, repo: Vc<TestRepo>) -> Vc<Box<dyn Module>> {
        if path.file_name().starts_with("collect") {
            Vc::upcast(MockCollectingModule::new(path, repo))
        } else if path.file_name().starts_with("proxy") {
            Vc::upcast(MockActivatableModule::new(path, repo))
        } else if path.file_name().starts_with("chunk") {
            Vc::upcast(MockChunkableModule::new(path, repo))
        } else {
            Vc::upcast(MockModule::new(path, repo))
        }
    }

    /// A [`MockModule`] that is also a [`ChunkableModule`], so that module batches treat it as
    /// they treat a module with code. It can't be turned into a chunk item.
    #[turbo_tasks::value]
    struct MockChunkableModule {
        inner: ResolvedVc<MockModule>,
    }

    #[turbo_tasks::value_impl]
    impl MockChunkableModule {
        #[turbo_tasks::function]
        async fn new(path: FileSystemPath, repo: ResolvedVc<TestRepo>) -> Result<Vc<Self>> {
            Ok(Self {
                inner: MockModule::new(path, *repo).to_resolved().await?,
            }
            .cell())
        }
    }

    #[turbo_tasks::value_impl]
    impl Asset for MockChunkableModule {
        #[turbo_tasks::function]
        fn content(&self) -> Vc<AssetContent> {
            panic!("MockChunkableModule::content shouldn't be called")
        }
    }

    #[turbo_tasks::value_impl]
    impl Module for MockChunkableModule {
        #[turbo_tasks::function]
        fn ident(&self) -> Vc<AssetIdent> {
            self.inner.ident()
        }

        #[turbo_tasks::function]
        fn source(&self) -> Vc<crate::source::OptionSource> {
            Vc::cell(None)
        }

        #[turbo_tasks::function]
        fn references(&self) -> Vc<ModuleReferences> {
            self.inner.references()
        }

        #[turbo_tasks::function]
        fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
            ModuleSideEffects::SideEffectful.cell()
        }
    }

    #[turbo_tasks::value_impl]
    impl ChunkableModule for MockChunkableModule {
        #[turbo_tasks::function]
        fn as_chunk_item(
            &self,
            _module_graph: Vc<ModuleGraph>,
            _chunking_context: Vc<Box<dyn ChunkingContext>>,
        ) -> Vc<Box<dyn ChunkItem>> {
            panic!("MockChunkableModule::as_chunk_item shouldn't be called")
        }
    }

    /// A [`MockModule`] that is also an [`ActivatableModule`].
    #[turbo_tasks::value]
    struct MockActivatableModule {
        inner: ResolvedVc<MockModule>,
    }

    #[turbo_tasks::value_impl]
    impl MockActivatableModule {
        #[turbo_tasks::function]
        async fn new(path: FileSystemPath, repo: ResolvedVc<TestRepo>) -> Result<Vc<Self>> {
            Ok(Self {
                inner: MockModule::new(path, *repo).to_resolved().await?,
            }
            .cell())
        }
    }

    #[turbo_tasks::value_impl]
    impl Asset for MockActivatableModule {
        #[turbo_tasks::function]
        fn content(&self) -> Vc<AssetContent> {
            panic!("MockActivatableModule::content shouldn't be called")
        }
    }

    #[turbo_tasks::value_impl]
    impl Module for MockActivatableModule {
        #[turbo_tasks::function]
        fn ident(&self) -> Vc<AssetIdent> {
            self.inner.ident()
        }

        #[turbo_tasks::function]
        fn source(&self) -> Vc<crate::source::OptionSource> {
            Vc::cell(None)
        }

        #[turbo_tasks::function]
        fn references(&self) -> Vc<ModuleReferences> {
            self.inner.references()
        }

        #[turbo_tasks::function]
        fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
            ModuleSideEffects::SideEffectful.cell()
        }
    }

    #[turbo_tasks::value_impl]
    impl ActivatableModule for MockActivatableModule {
        #[turbo_tasks::function]
        fn activated_references(&self) -> Vc<ModuleReferences> {
            self.inner.references()
        }
    }

    /// A [`MockModule`] that is also a [`CollectingModule`].
    #[turbo_tasks::value]
    struct MockCollectingModule {
        inner: ResolvedVc<MockModule>,
    }

    #[turbo_tasks::value_impl]
    impl MockCollectingModule {
        #[turbo_tasks::function]
        async fn new(path: FileSystemPath, repo: ResolvedVc<TestRepo>) -> Result<Vc<Self>> {
            Ok(Self {
                inner: MockModule::new(path, *repo).to_resolved().await?,
            }
            .cell())
        }
    }

    #[turbo_tasks::value_impl]
    impl Asset for MockCollectingModule {
        #[turbo_tasks::function]
        fn content(&self) -> Vc<AssetContent> {
            panic!("MockCollectingModule::content shouldn't be called")
        }
    }

    #[turbo_tasks::value_impl]
    impl Module for MockCollectingModule {
        #[turbo_tasks::function]
        fn ident(&self) -> Vc<AssetIdent> {
            self.inner.ident()
        }

        #[turbo_tasks::function]
        fn source(&self) -> Vc<crate::source::OptionSource> {
            Vc::cell(None)
        }

        #[turbo_tasks::function]
        fn references(&self) -> Vc<ModuleReferences> {
            self.inner.references()
        }

        #[turbo_tasks::function]
        fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
            ModuleSideEffects::SideEffectful.cell()
        }
    }

    #[turbo_tasks::value_impl]
    impl CollectingModule for MockCollectingModule {
        #[turbo_tasks::function]
        fn namespace(&self) -> Vc<RcStr> {
            Vc::cell(rcstr!("ns"))
        }

        #[turbo_tasks::function]
        fn as_chunk_item(
            &self,
            _module_graph: Vc<ModuleGraph>,
            _chunking_context: Vc<Box<dyn ChunkingContext>>,
            _entry_chunk_group: Vc<Modules>,
        ) -> Vc<Box<dyn ChunkItem>> {
            panic!("MockCollectingModule::as_chunk_item shouldn't be called")
        }
    }

    #[turbo_tasks::value]
    #[derive(ValueToString)]
    #[value_to_string(self.description)]
    struct MockModuleReference {
        asset: ResolvedVc<Box<dyn Module>>,
        description: RcStr,
        chunking_type: ChunkingType,
    }

    impl MockModuleReference {
        pub fn new(
            asset: ResolvedVc<Box<dyn Module>>,
            description: RcStr,
            chunking_type: ChunkingType,
        ) -> Vc<Self> {
            MockModuleReference {
                asset,
                description,
                chunking_type,
            }
            .cell()
        }
    }

    #[turbo_tasks::value_impl]
    impl ModuleReference for MockModuleReference {
        #[turbo_tasks::plain_function]
        fn resolve_reference(&self) -> Vc<ModuleResolveResult> {
            *ModuleResolveResult::module(self.asset)
        }

        fn chunking_type(&self) -> Option<ChunkingType> {
            Some(self.chunking_type.clone())
        }
    }

    /// Constructs a graph based on the provided dependency adjacency lists and calls the given test
    /// function.
    ///
    /// # Parameters
    /// - `entries`: A vector of entry module names (as `RcStr`). These are the starting points for
    ///   the graph.
    /// - `graph`: A map from module name (`RcStr`) to a vector of its dependency module names
    ///   (`RcStr`). Represents the adjacency list of the graph.
    /// - `test_fn`: A function that is called with:
    ///     - `ReadRef<SingleModuleGraph>`: The constructed module graph.
    ///     - `Vec<ResolvedVc<Box<dyn Module>>>`: The resolved entry modules.
    ///     - `FxHashMap<ResolvedVc<Box<dyn Module>>, RcStr>`: A mapping from module to its name for
    ///       easier analysis in tests.
    async fn run_graph_test(
        entries: Vec<RcStr>,
        graph: FxHashMap<RcStr, Vec<RcStr>>,
        test_fn: impl FnOnce(
            &ModuleGraph,
            Vec<ResolvedVc<Box<dyn Module>>>,
            FxHashMap<ResolvedVc<Box<dyn Module>>, RcStr>,
        ) -> Result<()>
        + Send
        + 'static,
    ) {
        #[turbo_tasks::value(serialization = "skip", eq = "manual", cell = "new")]
        struct SetupGraph {
            module_graph: ReadRef<ModuleGraph>,
            entry_modules: Vec<ResolvedVc<Box<dyn Module>>>,
            module_to_name: FxHashMap<ResolvedVc<Box<dyn Module>>, RcStr>,
        }

        #[turbo_tasks::function(operation, root)]
        async fn setup_graph(
            entries: Vec<RcStr>,
            graph_entries: Vec<(RcStr, Vec<RcStr>)>,
        ) -> Result<Vc<SetupGraph>> {
            let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
            let root = fs.root().await?;

            let repo = TestRepo::new(&root, graph_entries);
            let entry_modules = entries
                .iter()
                .map(|e| {
                    Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join(e).unwrap(), repo))
                        .to_resolved()
                })
                .try_join()
                .await?;
            let graph = SingleModuleGraph::new_with_entries(
                GraphEntries::resolved_cell(GraphEntries::new(
                    vec![ChunkGroupEntry::Entry {
                        modules: entry_modules.clone(),
                        heuristics: EntryHeuristics::default(),
                    }],
                    vec![],
                )),
                ModuleGraphOptions::default(),
            );

            // Create a simple name mapping to make analyzing the visitors easier.
            // Technically they could always pull this name off of the
            // `module.ident().await?.path.path` themselves but you cannot `await` in visitors.
            let module_to_name = graph
                .connect()
                .await?
                .modules
                .keys()
                .map(async |m| Ok((*m, m.ident().await?.path.path.clone())))
                .try_join()
                .await?
                .into_iter()
                .collect();
            let module_graph = ModuleGraph::from_graphs(vec![graph], None)
                .connect()
                .await?;

            Ok(SetupGraph {
                module_graph,
                entry_modules,
                module_to_name,
            }
            .cell())
        }

        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        let graph_entries = graph.into_iter().collect::<Vec<_>>();
        tt.run_once(async move {
            let setup = setup_graph(entries, graph_entries)
                .read_strongly_consistent()
                .await?;

            test_fn(
                &setup.module_graph,
                setup.entry_modules.clone(),
                setup.module_to_name.clone(),
            )
        })
        .await
        .unwrap();
    }

    /// Asserts that the ranks are a permutation of `0..n` and that every (non back-) edge in
    /// `edges` goes from a lower to a higher rank.
    fn assert_ranks(
        ranks: &FxHashMap<ResolvedVc<Box<dyn Module>>, usize>,
        module_to_name: &FxHashMap<ResolvedVc<Box<dyn Module>>, RcStr>,
        edges: &[(&str, &str)],
    ) -> FxHashMap<RcStr, usize> {
        let by_name: FxHashMap<RcStr, usize> = ranks
            .iter()
            .map(|(m, r)| (module_to_name[m].clone(), *r))
            .collect();
        assert_eq!(by_name.len(), ranks.len(), "modules must be ranked once");
        let mut sorted = ranks.values().copied().collect::<Vec<_>>();
        sorted.sort();
        assert_eq!(sorted, (0..ranks.len()).collect::<Vec<_>>());
        for (from, to) in edges {
            assert!(
                by_name[*from] < by_name[*to],
                "expected rank({from}) < rank({to}), ranks: {by_name:?}"
            );
        }
        by_name
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reverse_postorder_ranks_diamond() {
        run_graph_test(
            vec![rcstr!("a.js")],
            {
                // d is reachable via paths of length 1, 2 and 3
                let mut deps = FxHashMap::default();
                deps.insert(
                    rcstr!("a.js"),
                    vec![rcstr!("b.js"), rcstr!("d.js"), rcstr!("e.js")],
                );
                deps.insert(rcstr!("b.js"), vec![rcstr!("c.js")]);
                deps.insert(rcstr!("c.js"), vec![rcstr!("d.js")]);
                deps.insert(rcstr!("e.js"), vec![rcstr!("d.js")]);
                deps
            },
            |graph, entry_modules, module_to_name| {
                let ranks = graph.reverse_postorder_ranks(entry_modules.clone())?;
                assert_eq!(ranks.len(), 5);
                assert_ranks(
                    &ranks,
                    &module_to_name,
                    &[
                        ("a.js", "b.js"),
                        ("a.js", "d.js"),
                        ("a.js", "e.js"),
                        ("b.js", "c.js"),
                        ("c.js", "d.js"),
                        ("e.js", "d.js"),
                    ],
                );

                // Using the ranks as priority, every module is visited exactly once, even if the
                // visitor always continues.
                let visit_count = graph.traverse_edges_fixed_point_with_priority(
                    entry_modules
                        .iter()
                        .map(|m| (*m, std::cmp::Reverse(ranks[m])))
                        .collect::<Vec<_>>(),
                    &mut (),
                    |_, _, _, _| Ok(GraphTraversalAction::Continue),
                    |m, _| Ok(std::cmp::Reverse(ranks[&m])),
                )?;
                assert_eq!(visit_count, 5);
                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reverse_postorder_ranks_cycle() {
        run_graph_test(
            vec![rcstr!("a.js")],
            {
                let mut deps = FxHashMap::default();
                deps.insert(rcstr!("a.js"), vec![rcstr!("b.js")]);
                deps.insert(rcstr!("b.js"), vec![rcstr!("c.js")]);
                deps.insert(rcstr!("c.js"), vec![rcstr!("a.js"), rcstr!("d.js")]);
                deps
            },
            |graph, entry_modules, module_to_name| {
                let ranks = graph.reverse_postorder_ranks(entry_modules)?;
                assert_eq!(ranks.len(), 4);
                // c -> a is the back edge
                assert_ranks(
                    &ranks,
                    &module_to_name,
                    &[("a.js", "b.js"), ("b.js", "c.js"), ("c.js", "d.js")],
                );
                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reverse_postorder_ranks_multiple_entries() {
        run_graph_test(
            vec![rcstr!("a.js"), rcstr!("b.js")],
            {
                let mut deps = FxHashMap::default();
                deps.insert(rcstr!("a.js"), vec![rcstr!("b.js")]);
                deps.insert(rcstr!("b.js"), vec![rcstr!("c.js")]);
                deps
            },
            |graph, entry_modules, module_to_name| {
                let [a, b] = entry_modules[..] else {
                    panic!("expected two entries");
                };
                // The importing entry `a` must be ranked before `b`, independent of the order of
                // the entries, and duplicate entries are ignored.
                for entries in [vec![a, b], vec![b, a], vec![b, a, b, a]] {
                    let ranks = graph.reverse_postorder_ranks(entries)?;
                    assert_eq!(ranks.len(), 3);
                    assert_ranks(
                        &ranks,
                        &module_to_name,
                        &[("a.js", "b.js"), ("b.js", "c.js")],
                    );
                }
                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reverse_postorder_ranks_through_layered_graph() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::value]
            struct Results {
                ranks_from_child_entry: Vec<(RcStr, usize)>,
                ranks_from_all_entries: Vec<(RcStr, usize)>,
            }

            #[turbo_tasks::function(operation, root)]
            async fn layered_ranks_operation() -> Result<Vc<Results>> {
                let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
                let root = fs.root().await?;

                // a -> b -> c -> x -> y -> z, but x -> y -> z is in a parent graph, so the child
                // graph only contains a `VisitedModule` node for x
                let repo = TestRepo::new(
                    &root,
                    [
                        ("a.js", vec!["b.js"]),
                        ("b.js", vec!["c.js"]),
                        ("c.js", vec!["x.js"]),
                        ("x.js", vec!["y.js"]),
                        ("y.js", vec!["z.js"]),
                    ],
                );
                let make_module = |name| {
                    Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join(name).unwrap(), repo))
                        .to_resolved()
                };
                let x_module = make_module("x.js").await?;
                let a_module = make_module("a.js").await?;

                let parent_graph = SingleModuleGraph::new_with_entries(
                    GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                        modules: vec![x_module],
                        heuristics: EntryHeuristics::default(),
                    }])
                    .resolved_cell(),
                    ModuleGraphOptions::default(),
                );
                let module_graph = ModuleGraph::from_graphs(
                    vec![
                        parent_graph,
                        SingleModuleGraph::new_with_entries_visited(
                            GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                                modules: vec![a_module],
                                heuristics: EntryHeuristics::default(),
                            }])
                            .resolved_cell(),
                            VisitedModules::from_graph(parent_graph),
                            ModuleGraphOptions::default(),
                        ),
                    ],
                    None,
                )
                .connect()
                .await?;

                async fn named(
                    ranks: FxHashMap<ResolvedVc<Box<dyn Module>>, usize>,
                ) -> Result<Vec<(RcStr, usize)>> {
                    let mut ranks = ranks
                        .into_iter()
                        .map(async |(m, r)| Ok((m.ident().await?.path.path.clone(), r)))
                        .try_join()
                        .await?;
                    ranks.sort_by_key(|(_, r)| *r);
                    Ok(ranks)
                }

                Ok(Results {
                    ranks_from_child_entry: named(
                        module_graph.reverse_postorder_ranks([a_module])?,
                    )
                    .await?,
                    ranks_from_all_entries: named(
                        module_graph.reverse_postorder_ranks([x_module, a_module])?,
                    )
                    .await?,
                }
                .cell())
            }

            let results = layered_ranks_operation().read_strongly_consistent().await?;

            // Every module is ranked exactly once, with the `VisitedModule` x resolved to the
            // module in the parent graph, and the ranks follow the edges across the graphs.
            let expected = ["a.js", "b.js", "c.js", "x.js", "y.js", "z.js"]
                .into_iter()
                .enumerate()
                .map(|(i, name)| (RcStr::from(name), i))
                .collect::<Vec<_>>();
            assert_eq!(results.ranks_from_child_entry, expected);
            assert_eq!(results.ranks_from_all_entries, expected);

            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_entry_ranks_cached() {
        run_graph_test(
            vec![rcstr!("a.js"), rcstr!("e.js")],
            {
                // A diamond (a -> b, c -> d) and a cycle (d -> a)
                let mut deps = FxHashMap::default();
                deps.insert(rcstr!("a.js"), vec![rcstr!("b.js"), rcstr!("c.js")]);
                deps.insert(rcstr!("b.js"), vec![rcstr!("d.js")]);
                deps.insert(rcstr!("c.js"), vec![rcstr!("d.js")]);
                deps.insert(rcstr!("d.js"), vec![rcstr!("a.js")]);
                deps.insert(rcstr!("e.js"), vec![rcstr!("c.js")]);
                deps
            },
            |graph, _, _| {
                let shared = graph.entry_ranks()?;
                let expected =
                    graph.reverse_postorder_ranks(graph.all_chunk_group_entry_modules())?;
                assert_eq!(shared, &expected);
                assert_eq!(shared.len(), 5);
                // The second call returns the cached map
                assert!(std::ptr::eq(shared, graph.entry_ranks()?));
                Ok(())
            },
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_entry_ranks_new_snapshot() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::value]
            struct Results {
                old_len_before: usize,
                old_len_after: usize,
                old_unchanged: bool,
                new_len: usize,
                new_matches_fresh: bool,
                new_contains_c: bool,
                old_contains_c: bool,
            }

            #[turbo_tasks::function(operation, root)]
            async fn new_snapshot_operation() -> Result<Vc<Results>> {
                let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
                let root = fs.root().await?;

                async fn graph_for(
                    root: &FileSystemPath,
                    deps: Vec<(&'static str, Vec<&'static str>)>,
                ) -> Result<(ReadRef<ModuleGraph>, ResolvedVc<Box<dyn Module>>)> {
                    let repo = TestRepo::new(root, deps);
                    let module = |name| {
                        Vc::upcast::<Box<dyn Module>>(MockModule::new(
                            root.join(name).unwrap(),
                            repo,
                        ))
                        .to_resolved()
                    };
                    let a = module("a.js").await?;
                    let c = module("c.js").await?;
                    let graph = SingleModuleGraph::new_with_entries(
                        GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                            modules: vec![a],
                            heuristics: EntryHeuristics::default(),
                        }])
                        .resolved_cell(),
                        ModuleGraphOptions::default(),
                    );
                    let graph = ModuleGraph::from_graphs(vec![graph], None)
                        .connect()
                        .await?;
                    Ok((graph, c))
                }

                // The first graph: a -> b
                let (old_graph, old_c_module) =
                    graph_for(&root, vec![("a.js", vec!["b.js"])]).await?;
                let old_ranks = old_graph.entry_ranks()?;
                let old_len_before = old_ranks.len();

                // The edited graph: a -> b -> c
                let (new_graph, c_module) =
                    graph_for(&root, vec![("a.js", vec!["b.js"]), ("b.js", vec!["c.js"])]).await?;
                let new_ranks = new_graph.entry_ranks()?;
                let fresh =
                    new_graph.reverse_postorder_ranks(new_graph.all_chunk_group_entry_modules())?;

                Ok(Results {
                    old_len_before,
                    old_len_after: old_graph.entry_ranks()?.len(),
                    old_unchanged: std::ptr::eq(old_ranks, old_graph.entry_ranks()?),
                    new_len: new_ranks.len(),
                    new_matches_fresh: new_ranks == &fresh,
                    new_contains_c: new_ranks.contains_key(&c_module),
                    old_contains_c: old_ranks.contains_key(&old_c_module),
                }
                .cell())
            }

            let results = new_snapshot_operation().read_strongly_consistent().await?;
            assert_eq!(results.old_len_before, 2);
            assert_eq!(results.old_len_after, 2);
            assert!(results.old_unchanged);
            assert!(!results.old_contains_c);
            assert_eq!(results.new_len, 3);
            assert!(results.new_matches_fresh);
            assert!(results.new_contains_c);
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reverse_postorder_ranks_layer_snapshot_panics() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::function(operation, root)]
            async fn layer_panics_operation() -> Result<Vc<bool>> {
                let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
                let root = fs.root().await?;
                let repo = TestRepo::new(&root, [("a.js", vec!["b.js"])]);
                let a = Vc::upcast::<Box<dyn Module>>(MockModule::new(
                    root.join("a.js").unwrap(),
                    repo,
                ))
                .to_resolved()
                .await?;
                let graph = SingleModuleGraph::new_with_entries(
                    GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                        modules: vec![a],
                        heuristics: EntryHeuristics::default(),
                    }])
                    .resolved_cell(),
                    ModuleGraphOptions::default(),
                );
                let layers = ModuleGraph::from_graphs(vec![graph], None)
                    .connect()
                    .iter_graphs()
                    .await?;
                let layer = layers[0].connect().await?;
                let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _ = layer.reverse_postorder_ranks([a]);
                }))
                .is_err();
                Ok(Vc::cell(panicked))
            }

            assert!(*layer_panics_operation().read_strongly_consistent().await?);
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_traverse_edges_fixed_point_dedups_entries() {
        run_graph_test(
            vec![rcstr!("a.js"), rcstr!("b.js")],
            {
                let mut deps = FxHashMap::default();
                deps.insert(rcstr!("a.js"), vec![rcstr!("b.js")]);
                deps
            },
            |graph, entry_modules, _| {
                let [a, b] = entry_modules[..] else {
                    panic!("expected two entries");
                };
                let mut root_visits = 0;
                // `b` is an entry and reachable from the entry `a`, and `a` is passed twice. `a`
                // is visited first, its reference to the already queued entry `b` must not queue
                // `b` a second time.
                let visit_count = graph.traverse_edges_fixed_point_with_priority(
                    [(a, 1), (b, 0), (a, 1)],
                    &mut (),
                    |parent, _, _, _| {
                        if parent.is_none() {
                            root_visits += 1;
                        }
                        Ok(GraphTraversalAction::Continue)
                    },
                    |_, _| Ok(0),
                )?;
                assert_eq!(root_visits, 2);
                assert_eq!(visit_count, 2);
                Ok(())
            },
        )
        .await;
    }

    #[turbo_tasks::value]
    struct EntryOrder {
        swapped: turbo_tasks::State<bool>,
    }

    #[turbo_tasks::value(transparent)]
    struct ChunkGroupDescriptions(Vec<RcStr>);

    /// Builds a graph with two entries that each have an async child, in the order given by
    /// `order`, and describes the chunk groups that `get_chunk_groups_for_module` returns for
    /// `page1.js` and `lazy1.js`.
    ///
    /// ```text
    /// page1 -async-> lazy1
    /// page2 -async-> lazy2
    /// ```
    #[turbo_tasks::function(operation, root)]
    async fn chunk_groups_by_entry_order(
        order: ResolvedVc<EntryOrder>,
    ) -> Result<Vc<ChunkGroupDescriptions>> {
        let swapped = *order.await?.swapped.get();
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let repo = TestRepo::new_with_chunking_types(
            &root,
            [
                ("page1.js", vec!["lazy1.js"]),
                ("page2.js", vec!["lazy2.js"]),
            ],
            [
                ("page1.js", "lazy1.js", ChunkingType::Async),
                ("page2.js", "lazy2.js", ChunkingType::Async),
            ],
        );
        let module = |name: &str| {
            Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join(name).unwrap(), repo))
                .to_resolved()
        };
        let page1 = module("page1.js").await?;
        let page2 = module("page2.js").await?;
        let lazy1 = module("lazy1.js").await?;
        let entry = |module| ChunkGroupEntry::Entry {
            modules: vec![module],
            heuristics: EntryHeuristics::default(),
        };
        let mut entries = vec![entry(page1), entry(page2)];
        if swapped {
            entries.reverse();
        }
        let graph = SingleModuleGraph::new_with_entries(
            GraphEntries::resolved_cell(GraphEntries::new(entries, vec![])),
            ModuleGraphOptions::default(),
        );
        let chunk_group_info = ModuleGraph::from_graphs(vec![graph], None)
            .connect()
            .chunk_group_info();

        let mut descriptions = Vec::new();
        for module in [page1, lazy1] {
            let module_name = module.ident().await?.path.path.clone();
            for group in chunk_group_info
                .get_chunk_groups_for_module(*module)
                .await?
                .iter()
            {
                let kind = match &group.kind {
                    ChunkGroupKind::Entry => "entry",
                    ChunkGroupKind::Async(_) => "async",
                    _ => "other",
                };
                let chunk_group = chunk_group_info
                    .chunk_groups()
                    .get(&(group.index as usize))
                    .await?
                    .context("chunk group index out of range")?;
                let entry_names = chunk_group
                    .entries()
                    .map(async |entry| Ok(entry.ident().await?.path.path.clone()))
                    .try_join()
                    .await?;
                descriptions
                    .push(format!("{module_name}: {kind} {}", entry_names.join(",")).into());
            }
        }
        Ok(Vc::cell(descriptions))
    }

    /// Reordering the graph entries renumbers the chunk groups but keeps the same set of them.
    /// The recomputed `ChunkGroupInfo` must not compare equal to the old one: if it did, the cell
    /// would keep the old order while `module_chunk_groups` takes the new indices, and modules
    /// would map to another entry's chunk groups.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_chunk_group_info_reordered_entries() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let order = EntryOrder {
                swapped: turbo_tasks::State::new(false),
            }
            .resolved_cell();
            let expected = vec![
                rcstr!("page1.js: entry page1.js"),
                rcstr!("lazy1.js: async lazy1.js"),
            ];

            let descriptions = chunk_groups_by_entry_order(order)
                .read_strongly_consistent()
                .await?;
            assert_eq!(*descriptions, expected);

            order.await?.swapped.set(true);
            let descriptions = chunk_groups_by_entry_order(order)
                .read_strongly_consistent()
                .await?;
            assert_eq!(*descriptions, expected);
            Ok(())
        })
        .await
        .unwrap();
    }

    /// Builds a graph where `p.js` and `lazy.js` contain `shared.js`, and either `p.js` or (when
    /// `order` is swapped) `q.js` imports `lazy.js` dynamically. Returns the chunk groups in index
    /// order, followed by the ones in which `shared.js` is always available.
    #[turbo_tasks::function(operation, root)]
    async fn always_available_by_async_parent(
        order: ResolvedVc<EntryOrder>,
    ) -> Result<Vc<ChunkGroupDescriptions>> {
        let parent = if *order.await?.swapped.get() {
            "q.js"
        } else {
            "p.js"
        };
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let mut p_dependencies = vec!["shared.js"];
        let mut q_dependencies = vec![];
        if parent == "p.js" {
            p_dependencies.push("lazy.js");
        } else {
            q_dependencies.push("lazy.js");
        }
        let repo = TestRepo::new_with_chunking_types(
            &root,
            [
                ("p.js", p_dependencies),
                ("q.js", q_dependencies),
                ("lazy.js", vec!["shared.js"]),
            ],
            [(parent, "lazy.js", ChunkingType::Async)],
        );
        let module = |name: &str| {
            Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join(name).unwrap(), repo))
                .to_resolved()
        };
        let entry = |module| ChunkGroupEntry::Entry {
            modules: vec![module],
            heuristics: EntryHeuristics::default(),
        };
        let entries = vec![entry(module("p.js").await?), entry(module("q.js").await?)];
        let graph = SingleModuleGraph::new_with_entries(
            GraphEntries::resolved_cell(GraphEntries::new(entries, vec![])),
            ModuleGraphOptions::default(),
        );
        let chunk_group_info = ModuleGraph::from_graphs(vec![graph], None)
            .connect()
            .chunk_group_info();

        let mut descriptions = Vec::new();
        for chunk_group in chunk_group_info.chunk_groups().await?.iter() {
            let kind = match chunk_group {
                ChunkGroup::Entry(_) => "entry",
                ChunkGroup::Async(_) => "async",
                _ => "other",
            };
            for entry in chunk_group.entries() {
                descriptions.push(format!("{kind} {}", entry.ident().await?.path.path).into());
            }
        }
        let shared = module("shared.js").await?;
        let always_available = chunk_group_info
            .always_available_chunk_groups(true)
            .get(&shared)
            .await?;
        for index in always_available.iter().flat_map(|groups| groups.iter()) {
            descriptions.push(format!("available in {index}").into());
        }
        Ok(Vc::cell(descriptions))
    }

    /// Moving a dynamic import to another entry changes what is available in the async chunk group,
    /// but neither the chunk groups nor their indices. The result must follow the new parent.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_always_available_chunk_groups_follow_a_moved_import() {
        run_turbo_test(async {
            let order = EntryOrder {
                swapped: turbo_tasks::State::new(false),
            }
            .resolved_cell();
            let mut chunk_groups = None;
            for swapped in [false, true, false, true] {
                order.await?.swapped.set(swapped);
                let descriptions = always_available_by_async_parent(order)
                    .read_strongly_consistent()
                    .await?;
                let (groups, available) = descriptions.split_at(3);
                assert_eq!(groups, chunk_groups.get_or_insert_with(|| groups.to_vec()));
                assert_eq!(groups[2], "async lazy.js");
                if swapped {
                    assert!(available.is_empty(), "{available:?}");
                } else {
                    assert_eq!(available, [rcstr!("available in 2")]);
                }
            }
            Ok(())
        })
        .await;
    }

    #[turbo_tasks::value(serialization = "skip", eq = "manual", cell = "new")]
    struct ChunkGroupInfoTestGraph {
        chunk_group_info: ReadRef<ChunkGroupInfo>,
        module_to_name: FxHashMap<ResolvedVc<Box<dyn Module>>, RcStr>,
    }

    /// Two entries with heuristics, a diamond with paths of different lengths into a shared
    /// module, an async reference and an isolated reference with a merge tag:
    ///
    /// ```text
    /// page1 (clusters [0])                 page2 (clusters [1], high priority)
    ///  |-> a1 -> a2 -> shared <-------------|
    ///  |-> shared -> lib                    |-isolated(merge_tag "m")-> iso -> lib
    ///  |-async-> lazy -> lib
    /// ```
    #[turbo_tasks::function(operation, root)]
    async fn chunk_group_info_test_graph() -> Result<Vc<ChunkGroupInfoTestGraph>> {
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let repo = TestRepo::new_with_chunking_types(
            &root,
            [
                ("page1.js", vec!["a1.js", "shared.js", "lazy.js"]),
                ("a1.js", vec!["a2.js"]),
                ("a2.js", vec!["shared.js"]),
                ("page2.js", vec!["shared.js", "iso.js"]),
                ("shared.js", vec!["lib.js"]),
                ("lazy.js", vec!["lib.js"]),
                ("iso.js", vec!["lib.js"]),
            ],
            [
                ("page1.js", "lazy.js", ChunkingType::Async),
                (
                    "page2.js",
                    "iso.js",
                    ChunkingType::Isolated {
                        _ty: crate::chunk::ChunkGroupType::Entry,
                        merge_tag: Some(rcstr!("m")),
                    },
                ),
            ],
        );
        let module = |name: &str| {
            Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join(name).unwrap(), repo))
                .to_resolved()
        };
        let entries = vec![
            ChunkGroupEntry::Entry {
                modules: vec![module("page1.js").await?],
                heuristics: EntryHeuristics {
                    clusters: vec![0],
                    high_priority: false,
                },
            },
            ChunkGroupEntry::Entry {
                modules: vec![module("page2.js").await?],
                heuristics: EntryHeuristics {
                    clusters: vec![1],
                    high_priority: true,
                },
            },
        ];
        let graph = SingleModuleGraph::new_with_entries(
            GraphEntries::resolved_cell(GraphEntries::new(entries, vec![])),
            ModuleGraphOptions::default(),
        );
        let module_to_name = graph
            .connect()
            .await?
            .modules
            .keys()
            .map(async |m| Ok((*m, m.ident().await?.path.path.clone())))
            .try_join()
            .await?
            .into_iter()
            .collect();
        let chunk_group_info = ModuleGraph::from_graphs(vec![graph], None)
            .connect()
            .chunk_group_info()
            .await?;
        Ok(ChunkGroupInfoTestGraph {
            chunk_group_info,
            module_to_name,
        }
        .cell())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_chunk_group_info_semantics() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let setup = chunk_group_info_test_graph()
                .read_strongly_consistent()
                .await?;
            let names = &setup.module_to_name;
            let name = |m: &ResolvedVc<Box<dyn Module>>| names[m].to_string();
            let info = setup.chunk_group_info.clone();
            let chunk_groups = info.chunk_groups.await?;
            let chunking_heuristics = info.chunking_heuristics.await?;

            // Describe chunk groups by name, independent of their index.
            fn describe(
                info: &[ChunkGroup],
                index: usize,
                names: &FxHashMap<ResolvedVc<Box<dyn Module>>, RcStr>,
            ) -> String {
                let list = |modules: &[ResolvedVc<Box<dyn Module>>]| {
                    modules
                        .iter()
                        .map(|m| names[m].to_string())
                        .collect::<Vec<_>>()
                        .join(",")
                };
                match chunk_group_at(info, index).unwrap() {
                    ChunkGroup::Entry(modules) => format!("entry {}", list(modules)),
                    ChunkGroup::Async(module) => format!("async {}", names[module]),
                    ChunkGroup::IsolatedMerged {
                        parent,
                        merge_tag,
                        entries,
                    } => format!(
                        "isolated merged {merge_tag} [{}] of ({})",
                        list(entries),
                        describe(info, *parent, names)
                    ),
                    other => panic!("unexpected chunk group {other:?}"),
                }
            }

            let mut membership = info
                .module_chunk_groups
                .await?
                .iter()
                .map(|(module, groups)| {
                    let mut groups = groups
                        .iter()
                        .map(|i| describe(&chunk_groups, i as usize, names))
                        .collect::<Vec<_>>();
                    groups.sort();
                    (name(module), groups)
                })
                .collect::<Vec<_>>();
            membership.sort();

            let page1 = "entry page1.js";
            let page2 = "entry page2.js";
            let lazy = "async lazy.js";
            let iso = "isolated merged m [iso.js] of (entry page2.js)";
            let expected = |groups: &[&str]| {
                let mut groups = groups.iter().map(|s| s.to_string()).collect::<Vec<_>>();
                groups.sort();
                groups
            };
            assert_eq!(
                membership,
                vec![
                    ("a1.js".to_string(), expected(&[page1])),
                    ("a2.js".to_string(), expected(&[page1])),
                    ("iso.js".to_string(), expected(&[iso])),
                    ("lazy.js".to_string(), expected(&[lazy])),
                    ("lib.js".to_string(), expected(&[page1, page2, lazy, iso])),
                    ("page1.js".to_string(), expected(&[page1])),
                    ("page2.js".to_string(), expected(&[page2])),
                    ("shared.js".to_string(), expected(&[page1, page2])),
                ]
            );

            // Heuristics: async groups inherit from the groups of the referencing module, merged
            // groups from their parent group.
            let mut heuristics = (0..chunk_groups.len())
                .map(|i| {
                    (
                        describe(&chunk_groups, i, names),
                        chunking_heuristics.clusters[i].clone(),
                        chunking_heuristics.priority_routes.contains(i as u32),
                    )
                })
                .collect::<Vec<_>>();
            heuristics.sort();
            assert_eq!(
                heuristics,
                vec![
                    (lazy.to_string(), vec![0], false),
                    (page1.to_string(), vec![0], false),
                    (page2.to_string(), vec![1], true),
                    (iso.to_string(), vec![1], true),
                ]
            );

            Ok(())
        })
        .await
        .unwrap();
    }

    /// A module that is an entry of several entry chunk groups, together with a different module
    /// per group, and of a group of its own (listed last):
    ///
    /// ```text
    /// entry [main, app]     entry [main, page]     entry [main]
    /// main -> lib           app -> app_lib         page -> page_lib
    /// ```
    #[turbo_tasks::function(operation, root)]
    async fn shared_entry_test_graph() -> Result<Vc<ChunkGroupInfoTestGraph>> {
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let repo = TestRepo::new(
            &root,
            [
                ("main.js", vec!["lib.js"]),
                ("app.js", vec!["app_lib.js"]),
                ("page.js", vec!["page_lib.js"]),
            ],
        );
        let module = |name: &str| {
            Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join(name).unwrap(), repo))
                .to_resolved()
        };
        let main = module("main.js").await?;
        let entry = |modules| ChunkGroupEntry::Entry {
            modules,
            heuristics: EntryHeuristics::default(),
        };
        let entries = vec![
            entry(vec![main, module("app.js").await?]),
            entry(vec![main, module("page.js").await?]),
            entry(vec![main]),
        ];
        let graph = SingleModuleGraph::new_with_entries(
            GraphEntries::resolved_cell(GraphEntries::new(entries, vec![])),
            ModuleGraphOptions::default(),
        );
        let module_to_name = graph
            .connect()
            .await?
            .modules
            .keys()
            .map(async |m| Ok((*m, m.ident().await?.path.path.clone())))
            .try_join()
            .await?
            .into_iter()
            .collect();
        let chunk_group_info = ModuleGraph::from_graphs(vec![graph], None)
            .connect()
            .chunk_group_info()
            .await?;
        Ok(ChunkGroupInfoTestGraph {
            chunk_group_info,
            module_to_name,
        }
        .cell())
    }

    /// A module shared as an entry by several entry chunk groups is part of all of them, and so is
    /// everything it imports.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_chunk_group_info_shared_entry_module() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let setup = shared_entry_test_graph().read_strongly_consistent().await?;
            let names = &setup.module_to_name;
            let info = setup.chunk_group_info.clone();
            let chunk_groups = info.chunk_groups.await?;
            let describe = |index: u32| match chunk_group_at(&chunk_groups, index as usize) {
                Ok(ChunkGroup::Entry(modules)) => format!(
                    "entry {}",
                    modules
                        .iter()
                        .map(|m| names[m].to_string())
                        .collect::<Vec<_>>()
                        .join(",")
                ),
                other => panic!("unexpected chunk group {other:?}"),
            };
            let mut membership = info
                .module_chunk_groups
                .await?
                .iter()
                .map(|(module, groups)| {
                    let mut groups = groups.iter().map(describe).collect::<Vec<_>>();
                    groups.sort();
                    (names[module].to_string(), groups)
                })
                .collect::<Vec<_>>();
            membership.sort();

            let app = "entry main.js,app.js".to_string();
            let page = "entry main.js,page.js".to_string();
            let main = "entry main.js".to_string();
            let all = vec![main.clone(), app.clone(), page.clone()];
            assert_eq!(
                membership,
                vec![
                    ("app.js".to_string(), vec![app.clone()]),
                    ("app_lib.js".to_string(), vec![app]),
                    ("lib.js".to_string(), all.clone()),
                    ("main.js".to_string(), all),
                    ("page.js".to_string(), vec![page.clone()]),
                    ("page_lib.js".to_string(), vec![page]),
                ]
            );
            Ok(())
        })
        .await
        .unwrap();
    }

    // ---- nested entries ----

    #[turbo_tasks::value]
    struct NestedEntryTestReport {
        /// One line per chunk group, in index order: its identity, name hash and heuristics.
        chunk_groups: Vec<RcStr>,
        /// `collecting module in [entry modules]: collected modules`
        collected: Vec<RcStr>,
    }

    /// Builds a graph of these modules:
    ///
    /// ```text
    /// page -async-> lazy
    ///  |-emitted-> emit         (only if `with_collector`)
    ///  |-per entry-> collect    (only if `with_collector`)
    /// app1, app2 (no references)
    /// ```
    ///
    /// A collecting module must only be reachable from one entry, so use `with_collector` only when
    /// `page` is registered once.
    ///
    /// Each of `entries` is a path of modules: the last one is registered as an entry, nested in
    /// the ones before it (outermost first). Its heuristics are the cluster `path length` and high
    /// priority if it is nested. The entries from index `second_graph_start` on are in a second
    /// graph of the same [`ModuleGraph`].
    #[turbo_tasks::function(operation, root)]
    async fn nested_entry_test_report(
        entries: Vec<Vec<RcStr>>,
        second_graph_start: usize,
        with_collector: bool,
    ) -> Result<Vc<NestedEntryTestReport>> {
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let repo = TestRepo::new_with_chunking_types(
            &root,
            [(
                "page.js",
                if with_collector {
                    vec!["lazy.js", "emit.js", "collect.js"]
                } else {
                    vec!["lazy.js"]
                },
            )],
            [
                ("page.js", "lazy.js", test_chunking_type("async")),
                ("page.js", "emit.js", test_chunking_type("emitted")),
                ("page.js", "collect.js", test_chunking_type("per-entry")),
            ],
        );
        let mut graph_entries = Vec::new();
        for path in &entries {
            let mut entry = None;
            for (depth, name) in path.iter().enumerate() {
                let modules = vec![mock_module(root.join(name)?, repo).to_resolved().await?];
                // Only the heuristics of the registered entry itself may count.
                let heuristics = if depth + 1 == path.len() {
                    EntryHeuristics {
                        clusters: vec![path.len() as u16],
                        high_priority: path.len() > 1,
                    }
                } else {
                    EntryHeuristics {
                        clusters: vec![9],
                        high_priority: true,
                    }
                };
                entry = Some(match entry {
                    None => ChunkGroupEntry::Entry {
                        modules,
                        heuristics,
                    },
                    Some(parent) => ChunkGroupEntry::NestedEntry {
                        parent: Box::new(parent),
                        modules,
                        heuristics,
                    },
                });
            }
            graph_entries.push(entry.context("empty path")?);
        }
        let second = graph_entries.split_off(second_graph_start.min(graph_entries.len()));
        let first_graph = SingleModuleGraph::new_with_entries(
            GraphEntries::from_chunk_groups(graph_entries).resolved_cell(),
            ModuleGraphOptions::default(),
        );
        let mut graphs = vec![first_graph];
        if !second.is_empty() {
            graphs.push(SingleModuleGraph::new_with_entries_visited(
                GraphEntries::from_chunk_groups(second).resolved_cell(),
                VisitedModules::from_graph(first_graph),
                ModuleGraphOptions::default(),
            ));
        }
        let module_graph = ModuleGraph::from_graphs(graphs, None).connect();

        let info = module_graph.chunk_group_info();
        let chunk_groups = info.chunk_groups().await?;
        let hashes = info.chunk_group_ident_hashes().await?;
        let idents = info.chunk_group_idents().await?;
        let heuristics = info.await?.chunking_heuristics.await?;
        let keys = chunk_groups
            .iter()
            .map(|group| group.key())
            .collect::<turbo_tasks::OrderedAutoSet<_>>();
        assert_eq!(idents.len(), chunk_groups.len());
        assert_eq!(keys.len(), chunk_groups.len());

        let mut lines = Vec::new();
        for (index, key) in keys.iter().enumerate() {
            // key -> index -> identity -> index
            assert_eq!(info.get_index_of(key.clone()).await?, index);
            let ident = *info
                .chunk_group_key_to_ident()
                .get(key)
                .await?
                .context("key without identity")?;
            assert_eq!(ident, idents[index]);
            assert_eq!(
                info.chunk_group_ident_to_index()
                    .get(&ident)
                    .await?
                    .as_deref(),
                Some(&(index as u32))
            );
            lines.push(
                format!(
                    "{} | {} | {:x} | {:?} {}",
                    key.ident_str(&keys).await?,
                    ident.describe().await?,
                    hashes[index],
                    heuristics.clusters[index],
                    heuristics.priority_routes.contains(index as u32),
                )
                .into(),
            );
        }

        let names = async |modules: &[ResolvedVc<Box<dyn Module>>]| -> Result<String> {
            let mut names = Vec::new();
            for module in modules {
                names.push(module.ident().await?.path.path.to_string());
            }
            Ok(names.join(","))
        };
        let mut collected = Vec::new();
        for (module, groups) in module_graph.collected_modules().await?.iter() {
            for (entry_modules, references) in groups {
                let targets = references.iter().map(|(_, m)| *m).collect::<Vec<_>>();
                collected.push(
                    format!(
                        "{} in [{}]: {}",
                        names(&[*module]).await?,
                        names(entry_modules).await?,
                        names(&targets).await?
                    )
                    .into(),
                );
            }
        }

        Ok(NestedEntryTestReport {
            chunk_groups: lines,
            collected,
        }
        .cell())
    }

    fn entry_paths(paths: &[&[&str]]) -> Vec<Vec<RcStr>> {
        paths
            .iter()
            .map(|path| path.iter().map(|name| RcStr::from(*name)).collect())
            .collect()
    }

    /// The same page as an entry and nested in two different entries are three chunk groups. Their
    /// identities and heuristics don't depend on the order the entries are registered in, although
    /// the indices, including the ones of the parents, do.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_nested_entry_identity() {
        run_turbo_test(async {
            let report = async |paths: &[&[&str]], second_graph_start| {
                nested_entry_test_report(entry_paths(paths), second_graph_start, false)
                    .read_strongly_consistent()
                    .await
            };
            let first = report(
                &[
                    &["app1.js"],
                    &["app2.js"],
                    &["page.js"],
                    &["app1.js", "page.js"],
                    &["app2.js", "page.js"],
                ],
                usize::MAX,
            )
            .await?;
            let find = |prefix: &str| {
                let mut matches = first.chunk_groups.iter().filter(|l| l.starts_with(prefix));
                let line = matches
                    .next()
                    .unwrap_or_else(|| panic!("no {prefix} in {:#?}", first.chunk_groups));
                assert!(matches.next().is_none(), "two chunk groups {prefix}");
                line.as_str()
            };
            let page = "[\"[test]/page.js\"]";
            let plain = find(&format!("Entry({page})"));
            assert!(plain.ends_with("| [1] false"), "{plain}");
            for app in ["app1.js", "app2.js"] {
                let nested = find(&format!(
                    "NestedEntry {{ parent: Entry([\"[test]/{app}\"]), entries: {page} }}"
                ));
                assert!(nested.ends_with("| [2] true"), "{nested}");
                assert!(
                    nested.contains(&format!(
                        "| nested entry chunk group of [[test]/page.js] in entry chunk group of \
                         [[test]/{app}] |"
                    )),
                    "{nested}"
                );
            }

            // Reordered, with each nested entry before its parent, and split into two graphs.
            let sorted = |report: &NestedEntryTestReport| {
                let mut lines = report.chunk_groups.clone();
                lines.sort();
                lines
            };
            for second_graph_start in [usize::MAX, 2] {
                let other = report(
                    &[
                        &["app2.js", "page.js"],
                        &["app1.js", "page.js"],
                        &["page.js"],
                        &["app2.js"],
                        &["app1.js"],
                    ],
                    second_graph_start,
                )
                .await?;
                assert_ne!(first.chunk_groups, other.chunk_groups);
                assert_eq!(sorted(&first), sorted(&other));
            }
            Ok(())
        })
        .await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_nested_entry_collects_emitted_modules() {
        run_turbo_test(async {
            let report = nested_entry_test_report(
                entry_paths(&[&["app1.js"], &["app1.js", "page.js"]]),
                usize::MAX,
                true,
            )
            .read_strongly_consistent()
            .await?;
            assert_eq!(
                report.collected,
                vec![rcstr!("collect.js in [page.js]: emit.js")]
            );
            Ok(())
        })
        .await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_nested_entry_requires_registered_parent() {
        run_turbo_test(async {
            for paths in [
                // The parent isn't registered at all.
                &[&["app1.js", "page.js"][..]][..],
                // The parent is only registered nested in another entry.
                &[
                    &["app2.js"],
                    &["app2.js", "app1.js"],
                    &["app1.js", "page.js"],
                ],
            ] {
                let Err(error) = nested_entry_test_report(entry_paths(paths), usize::MAX, false)
                    .read_strongly_consistent()
                    .await
                else {
                    panic!("{paths:?} must be rejected");
                };
                let error = format!("{error:?}");
                assert!(error.contains("is not registered as an entry"), "{error}");
            }
            Ok(())
        })
        .await
    }

    // ---- merge-tagged self-references ----

    /// A module with a merge-tagged isolated self-reference, reached from the entry and from an
    /// async chunk group:
    ///
    /// ```text
    /// page -> proxy -isolated(merge_tag "m")-> proxy
    ///  |-async-> lazy -> proxy2 -isolated(merge_tag "m")-> proxy2
    /// proxy, proxy2 -> lib
    /// ```
    #[turbo_tasks::function(operation, root)]
    async fn self_reference_test_graph() -> Result<Vc<ChunkGroupInfoTestGraph>> {
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let merged = ChunkingType::Isolated {
            _ty: crate::chunk::ChunkGroupType::Entry,
            merge_tag: Some(rcstr!("m")),
        };
        let repo = TestRepo::new_with_chunking_types(
            &root,
            [
                ("page.js", vec!["proxy.js", "lazy.js"]),
                ("lazy.js", vec!["proxy2.js"]),
                ("proxy.js", vec!["proxy.js", "lib.js"]),
                ("proxy2.js", vec!["proxy2.js", "lib.js"]),
            ],
            [
                ("page.js", "lazy.js", ChunkingType::Async),
                ("proxy.js", "proxy.js", merged.clone()),
                ("proxy2.js", "proxy2.js", merged),
            ],
        );
        let page =
            Vc::upcast::<Box<dyn Module>>(MockModule::new(root.join("page.js").unwrap(), repo))
                .to_resolved()
                .await?;
        let graph = SingleModuleGraph::new_with_entries(
            GraphEntries::resolved_cell(GraphEntries::new(
                vec![ChunkGroupEntry::Entry {
                    modules: vec![page],
                    heuristics: EntryHeuristics::default(),
                }],
                vec![],
            )),
            ModuleGraphOptions::default(),
        );
        let module_to_name = graph
            .connect()
            .await?
            .modules
            .keys()
            .map(async |m| Ok((*m, m.ident().await?.path.path.clone())))
            .try_join()
            .await?
            .into_iter()
            .collect();
        let module_graph = ModuleGraph::from_graphs(vec![graph], None).connect();
        let chunk_group_info = module_graph.chunk_group_info().await?;
        // Batching derives the merged chunk groups from the edges again, it must agree with the
        // chunk group info.
        module_graph
            .module_batches(module_batches::BatchingConfig::new(
                module_batches::BatchingConfig {
                    use_heuristic: false,
                },
            ))
            .await?;
        Ok(ChunkGroupInfoTestGraph {
            chunk_group_info,
            module_to_name,
        }
        .cell())
    }

    /// A merge-tagged self-reference creates one merged chunk group per chunk group of the module
    /// (with the module as its entry), and doesn't nest merged groups into each other, which would
    /// never terminate.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_chunk_group_info_merged_self_reference() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        // Without the guard against nesting merged groups, computing the chunk group info doesn't
        // terminate, so this test hangs.
        tt.run_once(async move {
            let setup = self_reference_test_graph()
                .read_strongly_consistent()
                .await?;
            let names = &setup.module_to_name;
            let info = setup.chunk_group_info.clone();
            let chunk_groups = info.chunk_groups.await?;

            fn describe(
                info: &[ChunkGroup],
                index: usize,
                names: &FxHashMap<ResolvedVc<Box<dyn Module>>, RcStr>,
            ) -> String {
                match chunk_group_at(info, index).unwrap() {
                    ChunkGroup::Entry(modules) => format!(
                        "entry {}",
                        modules
                            .iter()
                            .map(|m| names[m].to_string())
                            .collect::<Vec<_>>()
                            .join(",")
                    ),
                    ChunkGroup::Async(module) => format!("async {}", names[module]),
                    ChunkGroup::IsolatedMerged {
                        parent,
                        merge_tag,
                        entries,
                    } => format!(
                        "isolated merged {merge_tag} [{}] of ({})",
                        entries
                            .iter()
                            .map(|m| names[m].to_string())
                            .collect::<Vec<_>>()
                            .join(","),
                        describe(info, *parent, names)
                    ),
                    other => panic!("unexpected chunk group {other:?}"),
                }
            }

            let mut membership = info
                .module_chunk_groups
                .await?
                .iter()
                .map(|(module, groups)| {
                    let mut groups = groups
                        .iter()
                        .map(|i| describe(&chunk_groups, i as usize, names))
                        .collect::<Vec<_>>();
                    groups.sort();
                    (names[module].to_string(), groups)
                })
                .collect::<Vec<_>>();
            membership.sort();

            let page = "entry page.js".to_string();
            let lazy = "async lazy.js".to_string();
            let proxy = "isolated merged m [proxy.js] of (entry page.js)".to_string();
            let proxy2 = "isolated merged m [proxy2.js] of (async lazy.js)".to_string();
            assert_eq!(
                membership,
                vec![
                    ("lazy.js".to_string(), vec![lazy.clone()]),
                    (
                        "lib.js".to_string(),
                        vec![lazy.clone(), page.clone(), proxy.clone(), proxy2.clone()]
                    ),
                    ("page.js".to_string(), vec![page.clone()]),
                    ("proxy.js".to_string(), vec![page.clone(), proxy.clone()]),
                    ("proxy2.js".to_string(), vec![lazy.clone(), proxy2.clone()]),
                ]
            );
            assert_eq!(chunk_groups.len(), 4);

            Ok(())
        })
        .await
        .unwrap();
    }

    // ---- async loader availability ----

    /// The chunking types used by the async loader availability test graphs, by short name.
    fn test_chunking_type(kind: &str) -> ChunkingType {
        match kind {
            "async" => ChunkingType::Async,
            "shared" => ChunkingType::Shared {
                inherit_async: false,
                merge_tag: None,
            },
            "shared-merged" => ChunkingType::Shared {
                inherit_async: false,
                merge_tag: Some(rcstr!("m")),
            },
            "isolated" => ChunkingType::Isolated {
                _ty: crate::chunk::ChunkGroupType::Entry,
                merge_tag: None,
            },
            "traced" => ChunkingType::Traced {
                mode: TracedMode::Entry,
            },
            "emitted" => ChunkingType::Emitted {
                namespace: rcstr!("ns"),
                emit_to_all_entries: false,
            },
            "per-entry" => ChunkingType::PerEntry,
            "web-worker" => ChunkingType::Worker {
                ty: crate::chunk::worker_type::WorkerType::WebWorker,
            },
            _ => panic!("unknown chunking type {kind}"),
        }
    }

    #[turbo_tasks::value(serialization = "skip", eq = "manual", cell = "new")]
    struct AsyncAvailabilityTestGraph {
        module_graph: ResolvedVc<ModuleGraph>,
        modules: FxHashMap<RcStr, ResolvedVc<Box<dyn Module>>>,
    }

    /// A graph with one `ChunkGroupEntry::Entry` per name in `entries` and one
    /// `ChunkGroupEntry::Async` per name in `async_entries`.
    #[turbo_tasks::function(operation, root)]
    async fn async_availability_test_graph(
        dependencies: Vec<(RcStr, Vec<RcStr>)>,
        chunking_types: Vec<(RcStr, RcStr, RcStr)>,
        entries: Vec<RcStr>,
        async_entries: Vec<RcStr>,
    ) -> Result<Vc<AsyncAvailabilityTestGraph>> {
        build_async_availability_test_graph(dependencies, chunking_types, entries, async_entries)
            .await
    }

    async fn build_async_availability_test_graph(
        dependencies: Vec<(RcStr, Vec<RcStr>)>,
        chunking_types: Vec<(RcStr, RcStr, RcStr)>,
        entries: Vec<RcStr>,
        async_entries: Vec<RcStr>,
    ) -> Result<Vc<AsyncAvailabilityTestGraph>> {
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let repo = TestRepo::new_with_chunking_types(
            &root,
            dependencies,
            chunking_types
                .iter()
                .map(|(from, to, kind)| (from.clone(), to.clone(), test_chunking_type(kind))),
        );
        let module = async |name: &RcStr| mock_module(root.join(name)?, repo).to_resolved().await;
        let mut graph_entries = Vec::new();
        for entry in &entries {
            graph_entries.push(ChunkGroupEntry::Entry {
                modules: vec![module(entry).await?],
                heuristics: EntryHeuristics::default(),
            });
        }
        for entry in &async_entries {
            graph_entries.push(ChunkGroupEntry::Async(module(entry).await?));
        }
        let graph = SingleModuleGraph::new_with_entries(
            GraphEntries::resolved_cell(GraphEntries::new(graph_entries, vec![])),
            ModuleGraphOptions::default(),
        );
        let modules = graph
            .connect()
            .await?
            .modules
            .keys()
            .map(async |m| Ok((m.ident().await?.path.path.clone(), *m)))
            .try_join()
            .await?
            .into_iter()
            .collect();
        let module_graph = ModuleGraph::from_graphs(vec![graph], None)
            .connect()
            .to_resolved()
            .await?;
        Ok(AsyncAvailabilityTestGraph {
            module_graph,
            modules,
        }
        .cell())
    }

    async fn run_turbo_test(test: impl Future<Output = Result<()>> + Send + 'static) {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(test).await.unwrap();
    }

    struct AsyncAvailabilityTest {
        module_graph: ResolvedVc<ModuleGraph>,
        modules: FxHashMap<RcStr, ResolvedVc<Box<dyn Module>>>,
    }

    impl AsyncAvailabilityTest {
        async fn new(
            dependencies: &[(&str, &[&str])],
            chunking_types: &[(&str, &str, &str)],
            entries: &[&str],
            async_entries: &[&str],
        ) -> Result<Self> {
            let names = |names: &[&str]| names.iter().map(|n| RcStr::from(*n)).collect::<Vec<_>>();
            let setup = async_availability_test_graph(
                dependencies
                    .iter()
                    .map(|(module, deps)| (RcStr::from(*module), names(deps)))
                    .collect(),
                chunking_types
                    .iter()
                    .map(|(from, to, kind)| ((*from).into(), (*to).into(), (*kind).into()))
                    .collect(),
                names(entries),
                names(async_entries),
            )
            .read_strongly_consistent()
            .await?;
            Ok(Self {
                module_graph: setup.module_graph,
                modules: setup.modules.clone(),
            })
        }

        fn module(&self, name: &str) -> ResolvedVc<Box<dyn Module>> {
            *self
                .modules
                .get(&RcStr::from(name))
                .unwrap_or_else(|| panic!("no module {name}"))
        }

        /// Inspects the graph from a task (top-level code may only read strongly consistent). Each
        /// query is `(pages, in_async_module, async module)`.
        async fn report(
            &self,
            queries: &[(&[&str], bool, &str)],
        ) -> Result<ReadRef<AsyncAvailabilityTestReport>> {
            async_availability_test_report(
                self.module_graph,
                self.modules
                    .iter()
                    .map(|(name, module)| (name.clone(), *module))
                    .collect(),
                queries
                    .iter()
                    .map(|(pages, in_async_module, module)| {
                        (
                            pages.iter().map(|p| RcStr::from(*p)).collect(),
                            *in_async_module,
                            RcStr::from(*module),
                        )
                    })
                    .collect(),
            )
            .read_strongly_consistent()
            .await
        }
    }

    #[turbo_tasks::value(serialization = "skip", eq = "manual", cell = "new")]
    struct AsyncAvailabilityTestReport {
        /// The relevant chunk groups of each async module, described by name.
        relevant: Vec<(String, Vec<String>, bool)>,
        /// For each query: the availability before and after narrowing, and the narrowed available
        /// chunk groups by name.
        narrowed: Vec<(AvailabilityInfo, AvailabilityInfo, Vec<String>)>,
        /// For each query: the available chunk groups before narrowing, by name.
        narrowed_input: Vec<Vec<String>>,
    }

    /// For each query, builds the availability that `chunk_group_content` produces for the entry
    /// chunk groups of `pages` (or the root availability), and narrows it for the async module.
    #[turbo_tasks::function(operation, root)]
    async fn async_availability_test_report(
        module_graph: ResolvedVc<ModuleGraph>,
        modules: Vec<(RcStr, ResolvedVc<Box<dyn Module>>)>,
        queries: Vec<(Vec<RcStr>, bool, RcStr)>,
    ) -> Result<Vc<AsyncAvailabilityTestReport>> {
        let by_name = modules.iter().cloned().collect::<FxHashMap<_, _>>();
        let names = modules
            .iter()
            .map(|(name, module)| (*module, name.clone()))
            .collect::<FxHashMap<_, _>>();
        let info = module_graph.chunk_group_info().await?;
        let chunk_groups = info.chunk_groups.await?;
        let describe = |groups: &Bitset| {
            let mut groups = groups
                .iter()
                .map(|index| describe_chunk_group(&chunk_groups, index as usize, &names))
                .collect::<Vec<_>>();
            groups.sort();
            groups
        };

        let mut relevant = info
            .async_loader_relevant_chunk_groups
            .await?
            .iter()
            .map(|(module, relevant)| {
                // Stored in a stable order, so that an entry only changes when its sets do.
                assert!(
                    relevant
                        .observed_chunk_groups
                        .windows(2)
                        .all(|w| w[0].iter().lt(w[1].iter())),
                    "observed chunk groups must be distinct and sorted"
                );
                (
                    names[module].to_string(),
                    describe(&relevant.chunk_groups),
                    relevant.needs_entry_group(),
                )
            })
            .collect::<Vec<_>>();
        relevant.sort();

        let mut narrowed = Vec::new();
        let mut narrowed_input = Vec::new();
        for (pages, in_async_module, module) in queries {
            let pages = pages.iter().map(|p| by_name[p]).collect::<Vec<_>>();
            let mut availability = AvailabilityInfo::root();
            for page in &pages {
                availability = availability
                    .with_chunk_group(module_graph, ChunkGroupKey::Entry(vec![*page]))
                    .await?;
            }
            if !pages.is_empty() {
                availability = availability.with_entry_group(ResolvedVc::cell(pages));
            }
            if in_async_module {
                availability = availability.in_async_module();
            }
            let result = availability
                .canonicalize_for_async_loader(module_graph, by_name[&module])
                .await?;
            // The canonical availability must answer every observed test like the original one.
            if let Some(relevant) = info
                .async_loader_relevant_chunk_groups
                .get(&by_name[&module])
                .await?
            {
                let chunk_groups = async |availability: AvailabilityInfo| -> Result<Bitset> {
                    Ok(match availability.available_chunk_groups() {
                        Some(available) => {
                            (*crate::chunk::available_chunk_groups::available_chunk_group_indices(
                                available,
                                module_graph,
                            )
                            .await?)
                                .clone()
                        }
                        None => Bitset::new(),
                    })
                };
                let before = chunk_groups(availability).await?;
                let after = chunk_groups(result).await?;
                for observed in &relevant.observed_chunk_groups {
                    assert_eq!(
                        observed.is_disjoint(&before),
                        observed.is_disjoint(&after),
                        "canonical availability changes the test for {observed:?}"
                    );
                }
            }
            let available = match result.available_chunk_groups() {
                Some(available) => {
                    let indices =
                        crate::chunk::available_chunk_groups::available_chunk_group_indices(
                            available,
                            module_graph,
                        )
                        .await?;
                    describe(&indices)
                }
                None => vec![],
            };
            narrowed_input.push(match availability.available_chunk_groups() {
                Some(available) => {
                    let indices =
                        crate::chunk::available_chunk_groups::available_chunk_group_indices(
                            available,
                            module_graph,
                        )
                        .await?;
                    describe(&indices)
                }
                None => vec![],
            });
            narrowed.push((availability, result, available));
        }

        Ok(AsyncAvailabilityTestReport {
            relevant,
            narrowed,
            narrowed_input,
        }
        .cell())
    }

    fn describe_chunk_group(
        info: &[ChunkGroup],
        index: usize,
        names: &FxHashMap<ResolvedVc<Box<dyn Module>>, RcStr>,
    ) -> String {
        let name = |module: &ResolvedVc<Box<dyn Module>>| names[module].to_string();
        match chunk_group_at(info, index).unwrap() {
            ChunkGroup::Entry(modules) => format!(
                "entry {}",
                modules.iter().map(name).collect::<Vec<_>>().join(",")
            ),
            ChunkGroup::Async(module) => format!("async {}", name(module)),
            ChunkGroup::Shared(module) => format!("shared {}", name(module)),
            ChunkGroup::Isolated(module) => format!("isolated {}", name(module)),
            ChunkGroup::Collected(module) => format!("collected {}", name(module)),
            ChunkGroup::Worker(module) => format!("worker {}", name(module)),
            ChunkGroup::SharedMerged {
                parent, merge_tag, ..
            } => format!(
                "shared merged {merge_tag} of ({})",
                describe_chunk_group(info, *parent, names)
            ),
            other => panic!("unexpected chunk group {other:?}"),
        }
    }

    fn relevant(
        module: &str,
        groups: &[&str],
        needs_entry_group: bool,
    ) -> (String, Vec<String>, bool) {
        let mut groups = groups.iter().map(|g| g.to_string()).collect::<Vec<_>>();
        groups.sort();
        (module.to_string(), groups, needs_entry_group)
    }

    #[turbo_tasks::value(serialization = "skip", eq = "manual", cell = "new")]
    struct AsyncParentsTestReport {
        /// For each async chunk group, the chunk groups found to emit its async loader.
        parents: Vec<(String, Vec<String>)>,
        /// Async modules that chunking chunk groups emits a loader for, but which none of these
        /// chunk groups is a parent of.
        missed: Vec<(Vec<String>, String)>,
    }

    /// Compares the parents of the async chunk groups with the async modules that
    /// `chunk_group_content` finds. Chunks each chunk group on its own and together with each other
    /// chunk group, for every single active entry and for all of them.
    #[turbo_tasks::function(operation, root)]
    async fn async_parents_test_report(
        module_graph: ResolvedVc<ModuleGraph>,
        modules: Vec<(RcStr, ResolvedVc<Box<dyn Module>>)>,
    ) -> Result<Vc<AsyncParentsTestReport>> {
        let names = modules
            .iter()
            .map(|(name, module)| (*module, name.clone()))
            .collect::<FxHashMap<_, _>>();
        let batching_config = BatchingConfig::new(BatchingConfig::default())
            .to_resolved()
            .await?;
        let info = module_graph.chunk_group_info().await?;
        let chunk_groups = info.chunk_groups.await?;
        let async_parents = info.async_chunk_group_parents.await?;
        let parents = &async_parents.parents;
        let async_group_index = chunk_groups
            .iter()
            .enumerate()
            .filter_map(|(index, group)| match group {
                ChunkGroup::Async(module) => Some((*module, index)),
                _ => None,
            })
            .collect::<FxHashMap<_, _>>();

        let describe = |index: usize| describe_chunk_group(&chunk_groups, index, &names);
        let mut report_parents = Vec::new();
        for (index, parents) in parents.iter().enumerate() {
            if !matches!(chunk_groups[index], ChunkGroup::Async(_)) {
                continue;
            }
            let mut parents = parents.iter().map(|&p| describe(p)).collect::<Vec<_>>();
            parents.sort();
            report_parents.push((describe(index), parents));
        }
        report_parents.sort();

        // Chunking only follows the references of collecting modules for the entries it is active
        // for. The parents have to cover every choice of active entries.
        let all_entries = chunk_groups
            .iter()
            .filter_map(|group| match group {
                ChunkGroup::Entry(modules) => Some(modules.iter().copied()),
                _ => None,
            })
            .flatten()
            .collect::<Vec<_>>();
        let mut active_entries = all_entries
            .iter()
            .map(|&entry| vec![entry])
            .collect::<Vec<_>>();
        active_entries.push(all_entries);

        let mut chunked_together = Vec::new();
        for first in 0..chunk_groups.len() {
            chunked_together.push(vec![first]);
            for second in first + 1..chunk_groups.len() {
                chunked_together.push(vec![first, second]);
            }
        }

        let mut missed = Vec::new();
        for entries in active_entries {
            let availability_info =
                AvailabilityInfo::root().with_entry_group(ResolvedVc::cell(entries));
            for indices in &chunked_together {
                let content = crate::chunk::chunk_group::chunk_group_content(
                    module_graph,
                    indices
                        .iter()
                        .map(|&index| chunk_groups[index].clone())
                        .collect(),
                    crate::chunk::chunk_group::ChunkGroupContentOptions {
                        availability_info,
                        can_split_async: true,
                        should_merge_modules: false,
                        batching_config,
                    },
                )
                .await?;
                for module in content.inner.async_modules.iter() {
                    let module = ResolvedVc::upcast::<Box<dyn Module>>(*module);
                    let found = async_group_index
                        .get(&module)
                        .is_some_and(|&target| indices.iter().any(|i| parents[target].contains(i)));
                    if !found {
                        missed.push((
                            indices.iter().map(|&i| describe(i)).collect(),
                            names[&module].to_string(),
                        ));
                    }
                }
            }
        }

        Ok(AsyncParentsTestReport {
            parents: report_parents,
            missed,
        }
        .cell())
    }

    /// Every chunk group that can emit an async loader is found as a parent, including through
    /// shared references that chunking follows inline, and matches what `chunk_group_content`
    /// emits.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_chunk_group_parents() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    (
                        "chunk-p.js",
                        &["chunk-lazy.js", "chunk-lib.js", "chunk-root.js"],
                    ),
                    ("chunk-lib.js", &["chunk-target.js"]),
                    ("chunk-lazy.js", &["chunk-leaf.js"]),
                    ("chunk-leaf.js", &["chunk-lazy.js"]),
                ],
                &[
                    ("chunk-p.js", "chunk-lazy.js", "async"),
                    ("chunk-p.js", "chunk-lib.js", "shared"),
                    ("chunk-p.js", "chunk-root.js", "async"),
                    ("chunk-lib.js", "chunk-target.js", "async"),
                    ("chunk-lazy.js", "chunk-leaf.js", "async"),
                    ("chunk-leaf.js", "chunk-lazy.js", "async"),
                ],
                &["chunk-p.js"],
                &["chunk-root.js"],
            )
            .await?;
            let report = async_parents_test_report(
                test.module_graph,
                test.modules
                    .iter()
                    .map(|(name, module)| (name.clone(), *module))
                    .collect(),
            )
            .read_strongly_consistent()
            .await?;
            assert_eq!(
                report.parents,
                vec![
                    (
                        "async chunk-lazy.js".to_string(),
                        vec![
                            "async chunk-leaf.js".to_string(),
                            "entry chunk-p.js".to_string()
                        ]
                    ),
                    (
                        "async chunk-leaf.js".to_string(),
                        vec!["async chunk-lazy.js".to_string()]
                    ),
                    (
                        "async chunk-root.js".to_string(),
                        vec!["entry chunk-p.js".to_string()]
                    ),
                    (
                        // `chunk-lib.js` is chunked inline as part of the entry, so the entry
                        // emits the loader too, not only the shared chunk group.
                        "async chunk-target.js".to_string(),
                        vec![
                            "entry chunk-p.js".to_string(),
                            "shared chunk-lib.js".to_string()
                        ]
                    ),
                ]
            );
            assert_eq!(report.missed, Vec::<(Vec<String>, String)>::new());
            Ok(())
        })
        .await;
    }

    /// Like above, for async loaders behind the other reference types. Chunking follows merged
    /// shared references and collected modules inline, but not isolated and traced references.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_chunk_group_parents_by_reference_type() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    (
                        "chunk-p.js",
                        &[
                            "chunk-lazy.js",
                            "chunk-emitted.js",
                            "chunk-merged.js",
                            "chunk-isolated.js",
                            "chunk-traced.js",
                        ],
                    ),
                    ("chunk-lazy.js", &["collect.js"]),
                    ("chunk-emitted.js", &["chunk-from-emitted.js"]),
                    ("chunk-merged.js", &["chunk-from-merged.js"]),
                    ("chunk-isolated.js", &["chunk-from-isolated.js"]),
                    ("chunk-traced.js", &["chunk-from-traced.js"]),
                ],
                &[
                    ("chunk-p.js", "chunk-lazy.js", "async"),
                    ("chunk-p.js", "chunk-emitted.js", "emitted"),
                    ("chunk-p.js", "chunk-merged.js", "shared-merged"),
                    ("chunk-p.js", "chunk-isolated.js", "isolated"),
                    ("chunk-p.js", "chunk-traced.js", "traced"),
                    ("chunk-lazy.js", "collect.js", "per-entry"),
                    ("chunk-emitted.js", "chunk-from-emitted.js", "async"),
                    ("chunk-merged.js", "chunk-from-merged.js", "async"),
                    ("chunk-isolated.js", "chunk-from-isolated.js", "async"),
                    ("chunk-traced.js", "chunk-from-traced.js", "async"),
                ],
                &["chunk-p.js"],
                &[],
            )
            .await?;
            let report = async_parents_test_report(
                test.module_graph,
                test.modules
                    .iter()
                    .map(|(name, module)| (name.clone(), *module))
                    .collect(),
            )
            .read_strongly_consistent()
            .await?;
            assert_eq!(report.missed, Vec::<(Vec<String>, String)>::new());
            assert_eq!(
                report.parents,
                vec![
                    (
                        // The collecting module in `chunk-lazy.js` pulls in `chunk-emitted.js`.
                        "async chunk-from-emitted.js".to_string(),
                        vec![
                            "async chunk-lazy.js".to_string(),
                            "collected chunk-emitted.js".to_string()
                        ]
                    ),
                    (
                        "async chunk-from-isolated.js".to_string(),
                        vec!["isolated chunk-isolated.js".to_string()]
                    ),
                    (
                        "async chunk-from-merged.js".to_string(),
                        vec![
                            "entry chunk-p.js".to_string(),
                            "shared merged m of (entry chunk-p.js)".to_string()
                        ]
                    ),
                    (
                        "async chunk-lazy.js".to_string(),
                        vec!["entry chunk-p.js".to_string()]
                    ),
                    // `chunk-from-traced.js` is never chunked, so it has no async chunk group.
                ]
            );
            Ok(())
        })
        .await;
    }

    /// Workers are chunk groups of their own, so only the worker emits the async loaders in it, not
    /// the chunk group that starts the worker. This also holds for workers started from a worker.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_chunk_group_parents_nested_workers() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("chunk-p.js", &["chunk-outer.js"]),
                    ("chunk-outer.js", &["chunk-lazy.js"]),
                    ("chunk-lazy.js", &["chunk-inner.js"]),
                    ("chunk-inner.js", &["chunk-leaf.js"]),
                ],
                &[
                    ("chunk-p.js", "chunk-outer.js", "web-worker"),
                    ("chunk-outer.js", "chunk-lazy.js", "async"),
                    ("chunk-lazy.js", "chunk-inner.js", "web-worker"),
                    ("chunk-inner.js", "chunk-leaf.js", "async"),
                ],
                &["chunk-p.js"],
                &[],
            )
            .await?;
            let report = async_parents_test_report(
                test.module_graph,
                test.modules
                    .iter()
                    .map(|(name, module)| (name.clone(), *module))
                    .collect(),
            )
            .read_strongly_consistent()
            .await?;
            assert_eq!(report.missed, Vec::<(Vec<String>, String)>::new());
            assert_eq!(
                report.parents,
                vec![
                    (
                        "async chunk-lazy.js".to_string(),
                        vec!["worker chunk-outer.js".to_string()]
                    ),
                    (
                        "async chunk-leaf.js".to_string(),
                        vec!["worker chunk-inner.js".to_string()]
                    ),
                ]
            );
            Ok(())
        })
        .await;
    }

    /// Two pages collect different modules in the same collecting module. Each collected module is
    /// only followed for its own page, but the parents contain it for both.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_chunk_group_parents_collected_for_one_entry() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("chunk-p1.js", &["chunk-lazy.js", "chunk-e1.js"]),
                    ("chunk-p2.js", &["chunk-lazy.js", "chunk-e2.js"]),
                    ("chunk-lazy.js", &["collect.js"]),
                    ("chunk-e1.js", &["chunk-from-e1.js"]),
                    ("chunk-e2.js", &["chunk-from-e2.js"]),
                ],
                &[
                    ("chunk-p1.js", "chunk-lazy.js", "async"),
                    ("chunk-p2.js", "chunk-lazy.js", "async"),
                    ("chunk-p1.js", "chunk-e1.js", "emitted"),
                    ("chunk-p2.js", "chunk-e2.js", "emitted"),
                    ("chunk-lazy.js", "collect.js", "per-entry"),
                    ("chunk-e1.js", "chunk-from-e1.js", "async"),
                    ("chunk-e2.js", "chunk-from-e2.js", "async"),
                ],
                &["chunk-p1.js", "chunk-p2.js"],
                &[],
            )
            .await?;
            let report = async_parents_test_report(
                test.module_graph,
                test.modules
                    .iter()
                    .map(|(name, module)| (name.clone(), *module))
                    .collect(),
            )
            .read_strongly_consistent()
            .await?;
            assert_eq!(report.missed, Vec::<(Vec<String>, String)>::new());
            assert_eq!(
                report.parents,
                vec![
                    (
                        "async chunk-from-e1.js".to_string(),
                        vec![
                            "async chunk-lazy.js".to_string(),
                            "collected chunk-e1.js".to_string()
                        ]
                    ),
                    (
                        "async chunk-from-e2.js".to_string(),
                        vec![
                            "async chunk-lazy.js".to_string(),
                            "collected chunk-e2.js".to_string()
                        ]
                    ),
                    (
                        "async chunk-lazy.js".to_string(),
                        vec![
                            "entry chunk-p1.js".to_string(),
                            "entry chunk-p2.js".to_string()
                        ]
                    ),
                ]
            );
            Ok(())
        })
        .await;
    }

    #[turbo_tasks::value(serialization = "skip", eq = "manual", cell = "new")]
    struct AlwaysAvailableTestReport {
        nested: Vec<(String, Vec<String>)>,
        flat: Vec<(String, Vec<String>)>,
    }

    #[turbo_tasks::function(operation, root)]
    async fn always_available_test_report(
        module_graph: ResolvedVc<ModuleGraph>,
        modules: Vec<(RcStr, ResolvedVc<Box<dyn Module>>)>,
    ) -> Result<Vc<AlwaysAvailableTestReport>> {
        let names = modules
            .iter()
            .map(|(name, module)| (*module, name.clone()))
            .collect::<FxHashMap<_, _>>();
        let info = module_graph.chunk_group_info();
        let chunk_groups = info.chunk_groups().await?;
        let report = async |nested_async_availability: bool| -> Result<Vec<_>> {
            let mut report = info
                .always_available_chunk_groups(nested_async_availability)
                .await?
                .iter()
                .map(|(module, groups)| {
                    let mut groups = groups
                        .iter()
                        .map(|index| describe_chunk_group(&chunk_groups, index as usize, &names))
                        .collect::<Vec<_>>();
                    groups.sort();
                    (names[module].to_string(), groups)
                })
                .collect::<Vec<_>>();
            report.sort();
            Ok(report)
        };
        Ok(AlwaysAvailableTestReport {
            nested: report(true).await?,
            flat: report(false).await?,
        }
        .cell())
    }

    /// The same graph gives different results depending on nested async availability. Explicit
    /// async roots and modules that only some parents provide are left out.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_always_available_chunk_groups() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["a.js", "page.js", "root.js", "one.js"]),
                    ("p2.js", &["a.js", "page.js"]),
                    ("a.js", &["b.js", "page.js", "parent.js", "one.js"]),
                    ("b.js", &["page.js", "parent.js"]),
                    ("root.js", &["page.js"]),
                ],
                &[
                    ("p1.js", "a.js", "async"),
                    ("p2.js", "a.js", "async"),
                    ("p1.js", "root.js", "async"),
                    ("a.js", "b.js", "async"),
                ],
                &["p1.js", "p2.js"],
                &["root.js"],
            )
            .await?;
            let report = always_available_test_report(
                test.module_graph,
                test.modules
                    .iter()
                    .map(|(name, module)| (name.clone(), *module))
                    .collect(),
            )
            .read_strongly_consistent()
            .await?;
            // `one.js` is missing, because `p2.js` doesn't provide it. `page.js` isn't available in
            // `root.js`, which can be chunked on its own.
            assert_eq!(
                report.nested,
                vec![
                    (
                        "page.js".to_string(),
                        vec!["async a.js".to_string(), "async b.js".to_string()]
                    ),
                    ("parent.js".to_string(), vec!["async b.js".to_string()]),
                ]
            );
            // `a.js` isn't available in `b.js`. What is available in `a.js` is, but only what both
            // pages provide as a chunk group, and they have none in common.
            assert_eq!(
                report.flat,
                vec![("page.js".to_string(), vec!["async a.js".to_string()])]
            );
            Ok(())
        })
        .await;
    }

    /// Two pages load the same async module, whose subgraph is disjoint from both pages: the
    /// narrowed availability is identical, so both share one async loader.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_disjoint() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["lazy.js", "s.js"]),
                    ("p2.js", &["lazy.js", "s.js"]),
                    ("lazy.js", &["leaf.js"]),
                ],
                &[("p1.js", "lazy.js", "async"), ("p2.js", "lazy.js", "async")],
                &["p1.js", "p2.js"],
                &[],
            )
            .await?;
            let report = test
                .report(&[(&["p1.js"], true, "lazy.js"), (&["p2.js"], true, "lazy.js")])
                .await?;
            assert_eq!(
                report.relevant,
                vec![relevant("lazy.js", &["async lazy.js"], false)]
            );

            let (p1_before, p1, _) = report.narrowed[0];
            let (p2_before, p2, _) = report.narrowed[1];
            assert_ne!(p1_before, p2_before);
            // Equal task inputs, so `async_loader_chunk_item(lazy, graph, availability)` is one
            // task for both pages.
            assert_eq!(p1, p2);
            assert_eq!(p1.available_chunk_groups(), None);
            assert_eq!(p1.entry_group(), None);
            assert!(p1.is_in_async_module());
            Ok(())
        })
        .await
    }

    /// Both pages and the async module use one shared module, like `react/jsx-runtime`. Both pages
    /// make the same modules available, so they share one loader.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_shared_with_all_pages() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["lazy.js", "runtime.js"]),
                    ("p2.js", &["lazy.js", "runtime.js"]),
                    ("lazy.js", &["runtime.js", "leaf.js"]),
                ],
                &[("p1.js", "lazy.js", "async"), ("p2.js", "lazy.js", "async")],
                &["p1.js", "p2.js"],
                &[],
            )
            .await?;
            let report = test
                .report(&[(&["p1.js"], true, "lazy.js"), (&["p2.js"], true, "lazy.js")])
                .await?;
            let (p1_before, p1, ref p1_available) = report.narrowed[0];
            let (p2_before, p2, _) = report.narrowed[1];
            assert_ne!(p1_before, p2_before);
            assert_eq!(p1, p2);
            assert_eq!(
                p1_available,
                &vec!["entry p1.js".to_string(), "entry p2.js".to_string()]
            );
            Ok(())
        })
        .await
    }

    /// A module shared between a page and the async module keeps that page's chunk group, which
    /// makes the module available in the async chunk group.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_shared_with_page() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["lazy.js", "shared.js"]),
                    ("p2.js", &["lazy.js"]),
                    ("lazy.js", &["shared.js"]),
                ],
                &[("p1.js", "lazy.js", "async"), ("p2.js", "lazy.js", "async")],
                &["p1.js", "p2.js"],
                &[],
            )
            .await?;
            let report = test
                .report(&[
                    (&["p1.js"], true, "lazy.js"),
                    (&["p2.js"], true, "lazy.js"),
                    (&["p1.js", "p2.js"], true, "lazy.js"),
                ])
                .await?;
            assert_eq!(
                report.relevant,
                vec![relevant(
                    "lazy.js",
                    &["async lazy.js", "entry p1.js"],
                    false
                )]
            );

            let (_, from_p1, ref from_p1_available) = report.narrowed[0];
            assert_eq!(from_p1_available, &vec!["entry p1.js".to_string()]);
            let (_, from_p2, _) = report.narrowed[1];
            assert_eq!(from_p2.available_chunk_groups(), None);

            // Narrowing to an equal set yields the same cell, however the input was built.
            let (_, from_both, _) = report.narrowed[2];
            assert_eq!(
                from_both.available_chunk_groups(),
                from_p1.available_chunk_groups()
            );
            Ok(())
        })
        .await
    }

    /// Nested async chunk groups are chunked with the availability of their parent, so the parent
    /// depends on what they observe, and on the chunk groups of the nested async loader (which
    /// includes importers outside of the parent).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_nested() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["a.js", "x.js"]),
                    ("p2.js", &["b.js"]),
                    ("a.js", &["b.js"]),
                    ("b.js", &["x.js"]),
                ],
                &[
                    ("p1.js", "a.js", "async"),
                    ("a.js", "b.js", "async"),
                    ("p2.js", "b.js", "async"),
                ],
                &["p1.js", "p2.js"],
                &[],
            )
            .await?;
            // The queries also check that the canonical availability keeps every observed test.
            let report = test
                .report(&[
                    (&["p1.js"], true, "a.js"),
                    (&["p2.js"], true, "a.js"),
                    (&["p1.js", "p2.js"], true, "a.js"),
                    (&["p1.js"], true, "b.js"),
                    (&["p2.js"], true, "b.js"),
                ])
                .await?;
            assert_eq!(
                report.relevant,
                vec![
                    relevant(
                        "a.js",
                        &["async a.js", "async b.js", "entry p1.js", "entry p2.js"],
                        false
                    ),
                    relevant("b.js", &["async b.js", "entry p1.js"], false),
                ]
            );
            Ok(())
        })
        .await
    }

    /// Chunking continues through shared references, so the members of shared (and shared merged)
    /// chunk groups count.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_shared_references() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["a.js", "y.js"]),
                    ("p2.js", &["w.js"]),
                    ("a.js", &["s.js", "t.js"]),
                    ("s.js", &["y.js"]),
                    ("t.js", &["w.js"]),
                ],
                &[
                    ("p1.js", "a.js", "async"),
                    ("a.js", "s.js", "shared"),
                    ("a.js", "t.js", "shared-merged"),
                ],
                &["p1.js", "p2.js"],
                &[],
            )
            .await?;
            assert_eq!(
                test.report(&[]).await?.relevant,
                vec![relevant(
                    "a.js",
                    &[
                        "async a.js",
                        "entry p1.js",
                        "entry p2.js",
                        "shared merged m of (async a.js)",
                        "shared s.js"
                    ],
                    false
                )]
            );
            Ok(())
        })
        .await
    }

    /// Async modules that import each other (and themselves) share the closure.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_cycles() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["a.js", "c.js", "d.js", "z.js"]),
                    ("a.js", &["b.js"]),
                    ("b.js", &["a.js", "z.js"]),
                    ("c.js", &["c.js"]),
                    ("d.js", &["q.js"]),
                ],
                &[
                    ("p1.js", "a.js", "async"),
                    ("a.js", "b.js", "async"),
                    ("b.js", "a.js", "async"),
                    ("p1.js", "c.js", "async"),
                    ("c.js", "c.js", "async"),
                    ("p1.js", "d.js", "async"),
                ],
                &["p1.js"],
                &[],
            )
            .await?;
            assert_eq!(
                test.report(&[]).await?.relevant,
                vec![
                    relevant("a.js", &["async a.js", "async b.js", "entry p1.js"], false),
                    relevant("b.js", &["async a.js", "async b.js", "entry p1.js"], false),
                    // The self import creates a loader for `c` inside of `c`.
                    relevant("c.js", &["async c.js", "entry p1.js"], false),
                    relevant("d.js", &["async d.js"], false),
                ]
            );
            Ok(())
        })
        .await
    }

    /// Chunking doesn't continue through isolated and traced references.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_isolated_and_traced() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["a.js", "w.js", "v.js"]),
                    ("a.js", &["i.js", "t.js"]),
                    ("i.js", &["w.js"]),
                    ("t.js", &["v.js"]),
                ],
                &[
                    ("p1.js", "a.js", "async"),
                    ("a.js", "i.js", "isolated"),
                    ("a.js", "t.js", "traced"),
                ],
                &["p1.js"],
                &[],
            )
            .await?;
            assert_eq!(
                test.report(&[]).await?.relevant,
                vec![relevant("a.js", &["async a.js"], false)]
            );
            Ok(())
        })
        .await
    }

    /// An async chunk group that is a graph entry, without an importer.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_async_entry() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[("p1.js", &["f.js"]), ("e.js", &["f.js"])],
                &[],
                &["p1.js"],
                &["e.js"],
            )
            .await?;
            assert_eq!(
                test.report(&[]).await?.relevant,
                vec![relevant("e.js", &["async e.js", "entry p1.js"], false)]
            );
            Ok(())
        })
        .await
    }

    /// Without available chunk groups there is nothing to narrow; the flags are kept.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_root() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[("p1.js", &["lazy.js"])],
                &[("p1.js", "lazy.js", "async")],
                &["p1.js"],
                &[],
            )
            .await?;
            let report = test
                .report(&[(&[], false, "lazy.js"), (&[], true, "lazy.js")])
                .await?;
            for (before, after, _) in &report.narrowed {
                assert_eq!(after, before);
            }
            assert!(!report.narrowed[0].1.is_in_async_module());
            assert!(report.narrowed[1].1.is_in_async_module());
            Ok(())
        })
        .await
    }

    /// A collecting module reads the entry group. Collected modules are chunked into the chunk
    /// group of the collecting module, so their chunk groups count too.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_collect() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[
                    ("p1.js", &["a.js", "b.js", "e.js"]),
                    ("p2.js", &["c.js"]),
                    ("a.js", &["collect.js"]),
                    ("b.js", &["h.js"]),
                    ("c.js", &["collect-empty.js"]),
                    ("e.js", &["g.js"]),
                ],
                &[
                    ("p1.js", "a.js", "async"),
                    ("p1.js", "b.js", "async"),
                    ("p2.js", "c.js", "async"),
                    ("p1.js", "e.js", "emitted"),
                    ("a.js", "collect.js", "per-entry"),
                    ("c.js", "collect-empty.js", "per-entry"),
                ],
                &["p1.js", "p2.js"],
                &[],
            )
            .await?;
            let report = test
                .report(&[(&["p1.js"], true, "a.js"), (&["p1.js"], true, "b.js")])
                .await?;
            assert_eq!(
                report.relevant,
                vec![
                    relevant("a.js", &["async a.js", "collected e.js"], true),
                    relevant("b.js", &["async b.js"], false),
                    // Nothing is collected, but the collecting module still reads the entry group.
                    relevant("c.js", &["async c.js"], true),
                ]
            );

            let (p1, a, _) = report.narrowed[0];
            assert_eq!(a.entry_group(), p1.entry_group());
            assert!(a.entry_group().is_some());
            let (_, b, _) = report.narrowed[1];
            assert_eq!(b.entry_group(), None);
            Ok(())
        })
        .await
    }

    /// An activatable module (a lazily compiled dynamic import) keeps the availability its loader
    /// is given, so that names derived from it don't change when it activates. Async targets whose
    /// chunking reaches it stop at it and use the subset filter instead of the canonical
    /// availability (which may contain chunk groups the activated subgraph would misread), keep the
    /// entry group, and don't change on activation either.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_activatable() {
        run_turbo_test(async {
            let dependencies = |active: bool| -> Vec<(&'static str, &'static [&'static str])> {
                let mut dependencies: Vec<(&str, &[&str])> = vec![
                    ("p1.js", &["a.js", "u.js", "runtime.js", "shared.js"]),
                    ("p2.js", &["a.js", "u.js", "runtime.js", "x.js"]),
                    ("a.js", &["proxy.js", "runtime.js", "shared.js"]),
                    ("u.js", &["runtime.js"]),
                ];
                if active {
                    dependencies.push(("proxy.js", &["leaf.js"]));
                    dependencies.push(("leaf.js", &["runtime.js", "x.js", "collect.js"]));
                }
                dependencies
            };
            let chunking_types = |active: bool| {
                let mut chunking_types = vec![
                    ("p1.js", "a.js", "async"),
                    ("p2.js", "a.js", "async"),
                    ("p1.js", "u.js", "async"),
                    ("p2.js", "u.js", "async"),
                    ("a.js", "proxy.js", "async"),
                ];
                if active {
                    chunking_types.push(("proxy.js", "leaf.js", "async"));
                    chunking_types.push(("leaf.js", "collect.js", "per-entry"));
                }
                chunking_types
            };
            let queries: &[(&[&str], bool, &str)] = &[
                (&["p1.js"], true, "a.js"),
                (&["p2.js"], true, "a.js"),
                (&["p1.js"], true, "u.js"),
                (&["p2.js"], true, "u.js"),
            ];

            let mut reports = Vec::new();
            for active in [false, true] {
                let test = AsyncAvailabilityTest::new(
                    &dependencies(active),
                    &chunking_types(active),
                    &["p1.js", "p2.js"],
                    &[],
                )
                .await?;
                let mut queries = queries.to_vec();
                if active {
                    // `proxy` and `leaf` are only chunked through `a`.
                    queries.push((&["p1.js"], true, "proxy.js"));
                    queries.push((&["p1.js"], true, "leaf.js"));
                }
                reports.push(test.report(&queries).await?);
            }
            let (inactive, active) = (&reports[0], &reports[1]);

            let relevant_of = |report: &AsyncAvailabilityTestReport, module: &str| {
                report.relevant.iter().find(|(m, ..)| m == module).cloned()
            };
            for (report, behind_proxy) in [(inactive, &[][..]), (active, &["async leaf.js"][..])] {
                // The activatable target keeps its availability.
                assert_eq!(relevant_of(report, "proxy.js"), None);
                // Its containing target stops at it and keeps the entry group. (The chunk groups
                // of `runtime.js` grow on activation, but only by chunk groups behind the proxy,
                // which are never available above it.)
                let mut groups = vec![
                    "async a.js",
                    "async proxy.js",
                    "async u.js",
                    "entry p1.js",
                    "entry p2.js",
                ];
                groups.extend(behind_proxy);
                assert_eq!(
                    relevant_of(report, "a.js"),
                    Some(relevant("a.js", &groups, true))
                );
                // An unrelated target is still canonical: both pages get the same availability,
                // which isn't a subset of either page's.
                let (_, from_p1, ref from_p1_available) = report.narrowed[2];
                let (_, from_p2, _) = report.narrowed[3];
                assert_eq!(from_p1, from_p2);
                assert!(from_p1_available.iter().any(|i| i == "entry p2.js"));
            }

            // The containing target uses the subset filter and keeps the entry group.
            for (index, report) in [inactive, active].into_iter().enumerate() {
                for query in 0..2 {
                    let (before, after, ref after_available) = report.narrowed[query];
                    let before_available = &report.narrowed_input[query];
                    assert!(
                        after_available.iter().all(|g| before_available.contains(g)),
                        "graph {index}, query {query}: {after_available:?} is not a subset of \
                         {before_available:?}"
                    );
                    assert!(after.entry_group().is_some());
                    assert_eq!(after.entry_group(), before.entry_group());
                }
            }
            // Activation doesn't change it.
            for query in 0..2 {
                assert_eq!(inactive.narrowed[query].2, active.narrowed[query].2);
            }

            // Behind the proxy, the activated target is canonicalized on its own (its collecting
            // module reads the entry group).
            assert_eq!(
                relevant_of(active, "leaf.js"),
                Some(relevant(
                    "leaf.js",
                    &[
                        "async a.js",
                        "async leaf.js",
                        "async u.js",
                        "entry p1.js",
                        "entry p2.js"
                    ],
                    true
                ))
            );
            // The proxy's own loader keeps the availability it is given.
            let (before, after, _) = active.narrowed[4];
            assert_eq!(after, before);
            // The activated target isn't limited to a subset: its canonical availability contains
            // chunk groups the input doesn't.
            let (_, _, ref leaf_available) = active.narrowed[5];
            assert!(
                leaf_available
                    .iter()
                    .any(|g| !active.narrowed_input[5].contains(g)),
                "{leaf_available:?} should be canonical"
            );
            Ok(())
        })
        .await
    }

    #[turbo_tasks::value(transparent)]
    struct TestStep(State<u32>);

    #[turbo_tasks::function(operation, root)]
    fn test_step_operation() -> Vc<TestStep> {
        TestStep(State::new(0)).cell()
    }

    /// Step 1: `a` and `b` don't read the entry group. Step 2: `b` does. Step 3: `a` does too.
    #[turbo_tasks::function(operation, root)]
    async fn test_relevant_chunk_groups_operation(
        step: ResolvedVc<TestStep>,
        a: ResolvedVc<Box<dyn Module>>,
        b: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<AsyncLoaderRelevantChunkGroupsMap>> {
        let step = *step.await?.get();
        let entry = |reaches_collecting_module| AsyncLoaderRelevantChunkGroups {
            observed_chunk_groups: Default::default(),
            chunk_groups: Default::default(),
            reaches_collecting_module,
            reaches_activatable: false,
        };
        Ok(Vc::cell(FxHashMap::from_iter([
            (a, entry(step >= 3)),
            (b, entry(step >= 2)),
        ])))
    }

    static NARROWED_EXECUTIONS: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);

    #[turbo_tasks::value]
    struct NarrowedTestResult {
        keeps_entry_group: bool,
        execution: usize,
    }

    #[turbo_tasks::function(operation, root)]
    async fn test_narrowed_operation(
        relevant: OperationVc<AsyncLoaderRelevantChunkGroupsMap>,
        module_graph: ResolvedVc<ModuleGraph>,
        module: ResolvedVc<Box<dyn Module>>,
        entry_group: ResolvedVc<Modules>,
    ) -> Result<Vc<NarrowedTestResult>> {
        let narrowed = AvailabilityInfo::root()
            .with_entry_group(entry_group)
            .canonicalize_for_async_loader_with(module_graph, relevant.connect(), module)
            .await?;
        Ok(NarrowedTestResult {
            keeps_entry_group: narrowed.entry_group().is_some(),
            execution: NARROWED_EXECUTIONS.fetch_add(1, std::sync::atomic::Ordering::SeqCst),
        }
        .cell())
    }

    /// Narrowing reads only the entry of the async module, so a change to another async module's
    /// entry doesn't invalidate it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_async_loader_availability_keyed_invalidation() {
        run_turbo_test(async {
            let test = AsyncAvailabilityTest::new(
                &[("p1.js", &["a.js", "b.js"])],
                &[("p1.js", "a.js", "async"), ("p1.js", "b.js", "async")],
                &["p1.js"],
                &[],
            )
            .await?;
            let step_op = test_step_operation();
            let step_vc = step_op.resolve().strongly_consistent().await?;
            let step = step_op.read_strongly_consistent().await?;
            step.set(1);

            let relevant = test_relevant_chunk_groups_operation(
                step_vc,
                test.module("a.js"),
                test.module("b.js"),
            );
            let entry_group = ResolvedVc::cell(vec![test.module("p1.js")]);
            let a = test_narrowed_operation(
                relevant,
                test.module_graph,
                test.module("a.js"),
                entry_group,
            );
            let b = test_narrowed_operation(
                relevant,
                test.module_graph,
                test.module("b.js"),
                entry_group,
            );

            let a1 = a.read_strongly_consistent().await?;
            let b1 = b.read_strongly_consistent().await?;
            assert!(!a1.keeps_entry_group);
            assert!(!b1.keeps_entry_group);

            // Only `b` changes.
            step.set(2);
            let a2 = a.read_strongly_consistent().await?;
            let b2 = b.read_strongly_consistent().await?;
            assert!(!a2.keeps_entry_group);
            assert!(b2.keeps_entry_group);
            assert_eq!(a1.execution, a2.execution, "`a` must not be invalidated");
            assert_ne!(b1.execution, b2.execution);

            // Only `a` changes.
            step.set(3);
            let a3 = a.read_strongly_consistent().await?;
            let b3 = b.read_strongly_consistent().await?;
            assert!(a3.keeps_entry_group);
            assert!(b3.keeps_entry_group);
            assert_ne!(a2.execution, a3.execution);
            assert_eq!(b2.execution, b3.execution, "`b` must not be invalidated");
            Ok(())
        })
        .await
    }

    /// `p1.js` loads `a.js` and `b.js` asynchronously. From step 2 on, `b.js` also loads
    /// `extra.js` asynchronously, which adds a chunk group (and a module) to the graph without
    /// changing anything about `a.js`.
    #[turbo_tasks::function(operation, root)]
    async fn changing_chunk_group_test_graph(
        step: ResolvedVc<TestStep>,
    ) -> Result<Vc<AsyncAvailabilityTestGraph>> {
        let step = *step.await?.get();
        let mut dependencies = vec![(rcstr!("p1.js"), vec![rcstr!("a.js"), rcstr!("b.js")])];
        let mut chunking_types = vec![
            (rcstr!("p1.js"), rcstr!("a.js"), rcstr!("async")),
            (rcstr!("p1.js"), rcstr!("b.js"), rcstr!("async")),
        ];
        if step >= 2 {
            dependencies.push((rcstr!("b.js"), vec![rcstr!("extra.js")]));
            chunking_types.push((rcstr!("b.js"), rcstr!("extra.js"), rcstr!("async")));
        }
        build_async_availability_test_graph(
            dependencies,
            chunking_types,
            vec![rcstr!("p1.js")],
            vec![],
        )
        .await
    }

    /// `p1.js` loads `a.js` asynchronously. From step 2 on it also loads `x.js` asynchronously.
    /// The traversal discovers `x.js`'s chunk group before `a.js`'s, which renumbers `a.js`'s (the
    /// test asserts this premise).
    #[turbo_tasks::function(operation, root)]
    async fn renumbering_chunk_group_test_graph(
        step: ResolvedVc<TestStep>,
    ) -> Result<Vc<AsyncAvailabilityTestGraph>> {
        let step = *step.await?.get();
        let mut dependencies = vec![rcstr!("a.js")];
        let mut chunking_types = vec![(rcstr!("p1.js"), rcstr!("a.js"), rcstr!("async"))];
        if step >= 2 {
            dependencies.push(rcstr!("x.js"));
            chunking_types.push((rcstr!("p1.js"), rcstr!("x.js"), rcstr!("async")));
        }
        build_async_availability_test_graph(
            vec![(rcstr!("p1.js"), dependencies)],
            chunking_types,
            vec![rcstr!("p1.js")],
            vec![],
        )
        .await
    }

    #[turbo_tasks::value]
    struct RenumberingTestResult {
        /// The availability after chunking `p1.js`'s entry group and then `a.js`'s async group.
        available: Option<ResolvedVc<AvailableChunkGroups>>,
        /// Its members, by current index.
        indices: Vec<u32>,
        /// The current index of `a.js`'s async chunk group.
        index_of_a: u32,
    }

    #[turbo_tasks::function(operation, root)]
    async fn renumbering_availability_operation(
        module_graph: ResolvedVc<ModuleGraph>,
        p1: ResolvedVc<Box<dyn Module>>,
        a: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<RenumberingTestResult>> {
        let available = AvailabilityInfo::root()
            .with_chunk_group(module_graph, ChunkGroupKey::Entry(vec![p1]))
            .await?
            .with_chunk_group(module_graph, ChunkGroupKey::Async(a))
            .await?
            .available_chunk_groups();
        let indices = match available {
            Some(available) => available_chunk_group_indices(available, module_graph)
                .await?
                .iter()
                .collect(),
            None => vec![],
        };
        let index_of_a = module_graph
            .chunk_group_info()
            .get_index_of(ChunkGroupKey::Async(a))
            .await? as u32;
        Ok(RenumberingTestResult {
            available,
            indices,
            index_of_a,
        }
        .cell())
    }

    /// Inserting a chunk group earlier in the order renumbers the later ones, but an availability
    /// built from them keeps its task identity and resolves to the new indices.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_availability_survives_renumbering() {
        run_turbo_test(async {
            let step_op = test_step_operation();
            let step_vc = step_op.resolve().strongly_consistent().await?;
            let step = step_op.read_strongly_consistent().await?;
            step.set(1);

            let graph_op = renumbering_chunk_group_test_graph(step_vc);
            let graph1 = graph_op.read_strongly_consistent().await?;
            let module = |graph: &AsyncAvailabilityTestGraph, name: &str| {
                *graph
                    .modules
                    .get(&RcStr::from(name))
                    .unwrap_or_else(|| panic!("no module {name}"))
            };
            let p1 = module(&graph1, "p1.js");
            let a = module(&graph1, "a.js");
            let result_op = renumbering_availability_operation(graph1.module_graph, p1, a);
            let before = result_op.read_strongly_consistent().await?;
            assert!(before.available.is_some());
            assert_eq!(before.indices.len(), 2);
            assert!(before.indices.contains(&before.index_of_a));

            step.set(2);
            let graph2 = graph_op.read_strongly_consistent().await?;
            assert!(graph2.modules.contains_key(&RcStr::from("x.js")));
            assert_eq!(graph2.module_graph, graph1.module_graph);
            let after = result_op.read_strongly_consistent().await?;
            // The premise: `a.js`'s chunk group was renumbered.
            assert_ne!(after.index_of_a, before.index_of_a);
            assert_eq!(
                after.available, before.available,
                "renumbering must not change the availability's task identity"
            );
            assert_eq!(after.indices.len(), 2);
            assert!(after.indices.contains(&after.index_of_a));
            Ok(())
        })
        .await
    }

    #[turbo_tasks::value]
    struct ChunkGroupReadsTestResult {
        /// The chunk groups of `a.js`, by index.
        groups_of_a: Vec<u32>,
        /// The chunk groups that contain a loader of `a.js`, by index.
        loader_groups_of_a: Vec<u32>,
        /// The index of `a.js`'s async chunk group.
        index_of_a: u32,
    }

    #[turbo_tasks::function(operation, root)]
    async fn chunk_group_reads_test_operation(
        module_graph: ResolvedVc<ModuleGraph>,
        a: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<ChunkGroupReadsTestResult>> {
        let chunk_group_info = module_graph.chunk_group_info();
        let groups_of_a = chunk_group_info
            .get_chunk_groups_for_module(*a)
            .await?
            .iter()
            .map(|g| g.index)
            .collect();
        let loader_groups_of_a = chunk_group_info
            .get_async_loader_ancestor_chunk_groups(*a)
            .await?
            .iter()
            .copied()
            .collect();
        let index_of_a = chunk_group_info
            .get_index_of(ChunkGroupKey::Async(a))
            .await? as u32;
        let chunk_group = chunk_group_info
            .get_chunk_group(ChunkGroupKey::Async(a))
            .await?;
        assert!(matches!(chunk_group, ChunkGroup::Async(m) if m == a));
        Ok(ChunkGroupReadsTestResult {
            groups_of_a,
            loader_groups_of_a,
            index_of_a,
        }
        .cell())
    }

    fn task_executions(name: &str) -> u64 {
        let stats =
            serde_json::to_value(turbo_tasks::turbo_tasks().task_statistics().get()).unwrap();
        stats
            .as_object()
            .unwrap()
            .iter()
            .filter(|(key, _)| key.ends_with(name))
            .map(|(_, value)| value["executions"].as_u64().unwrap_or(0))
            .sum()
    }

    /// Reading one chunk group's data doesn't depend on the whole `ChunkGroupInfo`: adding an
    /// unrelated chunk group doesn't re-execute the per-module chunk group lookups of `a.js`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_chunk_group_info_reads_are_narrow() {
        run_turbo_test(async {
            turbo_tasks::turbo_tasks().task_statistics().enable();
            let step_op = test_step_operation();
            let step_vc = step_op.resolve().strongly_consistent().await?;
            let step = step_op.read_strongly_consistent().await?;
            step.set(1);

            let graph_op = changing_chunk_group_test_graph(step_vc);
            let graph1 = graph_op.read_strongly_consistent().await?;
            let module = |graph: &AsyncAvailabilityTestGraph, name: &str| {
                *graph
                    .modules
                    .get(&RcStr::from(name))
                    .unwrap_or_else(|| panic!("no module {name}"))
            };
            let a = module(&graph1, "a.js");
            let reads = chunk_group_reads_test_operation(graph1.module_graph, a);
            let read1 = reads.read_strongly_consistent().await?;
            assert!(!read1.groups_of_a.is_empty());
            assert!(!read1.loader_groups_of_a.is_empty());
            let lookups1 = task_executions("ChunkGroupInfo::get_chunk_groups_for_module");
            let loaders1 =
                task_executions("ChunkGroupInfo::get_async_loader_ancestor_chunk_groups");
            assert!(lookups1 >= 1 && loaders1 >= 1, "{lookups1} {loaders1}");

            // Add a chunk group that has nothing to do with `a.js`.
            step.set(2);
            let graph2 = graph_op.read_strongly_consistent().await?;
            assert!(graph2.modules.contains_key(&RcStr::from("extra.js")));
            assert_eq!(graph2.module_graph, graph1.module_graph);
            assert_eq!(module(&graph2, "a.js"), a);
            let read2 = reads.read_strongly_consistent().await?;
            // The premise: nothing about `a.js` changed.
            assert_eq!(read2.groups_of_a, read1.groups_of_a);
            assert_eq!(read2.loader_groups_of_a, read1.loader_groups_of_a);
            assert_eq!(read2.index_of_a, read1.index_of_a);
            assert_eq!(
                task_executions("ChunkGroupInfo::get_chunk_groups_for_module"),
                lookups1,
                "the chunk groups of `a.js` must not be recomputed"
            );
            assert_eq!(
                task_executions("ChunkGroupInfo::get_async_loader_ancestor_chunk_groups"),
                loaders1,
                "the loader chunk groups of `a.js` must not be recomputed"
            );
            Ok(())
        })
        .await
    }

    /// Two chunk groups, with the entries `a.js` and `b.js`. Both reference `chunk-s1.js` and
    /// `chunk-s2.js`, which therefore are one batch group. From step 2 on, both entries reference
    /// them in the other order, so whichever entry is walked first finds them in the other order.
    /// `b.js` references `x.js` between the two, so they never become one batch.
    #[turbo_tasks::function(operation, root)]
    async fn batch_group_test_graph(step: ResolvedVc<TestStep>) -> Result<Vc<ModuleGraph>> {
        let fs = VirtualFileSystem::new_with_name(rcstr!("test"));
        let root = fs.root().await?;
        let (first, second) = if *step.await?.get() >= 2 {
            ("chunk-s2.js", "chunk-s1.js")
        } else {
            ("chunk-s1.js", "chunk-s2.js")
        };
        let repo = TestRepo::new(
            &root,
            [
                ("a.js", vec![first, second]),
                ("b.js", vec![first, "x.js", second]),
            ],
        );
        let entries = ["a.js", "b.js"]
            .into_iter()
            .map(async |name| {
                Ok(ChunkGroupEntry::Entry {
                    modules: vec![mock_module(root.join(name)?, repo).to_resolved().await?],
                    heuristics: EntryHeuristics::default(),
                })
            })
            .try_join()
            .await?;
        let graph = SingleModuleGraph::new_with_entries(
            GraphEntries::from_chunk_groups(entries).resolved_cell(),
            ModuleGraphOptions::default(),
        );
        Ok(ModuleGraph::from_graphs(vec![graph], None).connect())
    }

    #[turbo_tasks::value]
    struct BatchGroupTestResult {
        group: ResolvedVc<ModuleBatchGroup>,
        /// The file names of the group's modules, sorted.
        names: Vec<RcStr>,
    }

    /// The batch group that contains the module named `name`.
    #[turbo_tasks::function(operation, root)]
    async fn batch_group_operation(
        graph: OperationVc<ModuleGraph>,
        name: RcStr,
    ) -> Result<Vc<BatchGroupTestResult>> {
        let graph = graph.connect();
        let mut found = None;
        for module in graph.await?.iter_nodes() {
            if module.ident().await?.path.file_name() == name.as_str() {
                found = Some(module);
            }
        }
        let module = found.context("the graph has no module of that name")?;
        let batches = graph
            .module_batches(BatchingConfig::new(BatchingConfig::default()))
            .await?;
        let group = batches
            .get_batch_group(&ModuleOrBatch::Module(module))
            .context("the module is in no batch group")?;
        let mut names = group
            .await?
            .items
            .iter()
            .map(async |item| match item {
                ModuleOrBatch::Module(module) => {
                    Ok(RcStr::from(module.ident().await?.path.file_name()))
                }
                _ => anyhow::bail!("expected the group to consist of modules"),
            })
            .try_join()
            .await?;
        names.sort();
        Ok(BatchGroupTestResult { group, names }.cell())
    }

    /// A batch group is the same group for as long as it holds the same modules for the same
    /// chunk groups. The order in which the modules were found is not part of it: when a module
    /// references the group's modules in another order, the group is not a new one, which every
    /// chunk group that contains it would have to chunk again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_batch_group_is_independent_of_discovery_order() {
        run_turbo_test(async {
            let step_op = test_step_operation();
            let step_vc = step_op.resolve().strongly_consistent().await?;
            let step = step_op.read_strongly_consistent().await?;
            step.set(1);

            let group_op =
                batch_group_operation(batch_group_test_graph(step_vc), rcstr!("chunk-s1.js"));
            let before = group_op.read_strongly_consistent().await?;
            assert_eq!(
                before.names,
                vec![rcstr!("chunk-s1.js"), rcstr!("chunk-s2.js")]
            );

            step.set(2);
            let after = group_op.read_strongly_consistent().await?;
            assert_eq!(after.names, before.names);
            assert_eq!(
                after.group, before.group,
                "the same modules for the same chunk groups must be the same batch group"
            );
            Ok(())
        })
        .await
    }
}
