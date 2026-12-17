use std::{
    cmp::Reverse,
    future::IntoFuture,
    sync::{LazyLock, OnceLock},
};

use anyhow::{Context, Result};
use auto_hash_map::AutoSet;
use bincode::{Decode, Encode};
use petgraph::{
    Direction,
    graph::{DiGraph, NodeIndex},
    visit::EdgeRef,
};
use rustc_hash::{FxHashMap, FxHashSet};
use tracing::Instrument;
use turbo_bitset::Bitset;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    FxIndexMap, FxIndexSet, NonLocalValue, OperationVc, ResolvedVc, TryJoinIterExt, Vc,
};

use crate::{
    chunk::{ChunkingType, MergeableModule},
    module::Module,
    module_graph::{
        GraphEdgeIndex, GraphNodeIndex, ModuleGraph, RefData, SingleModuleGraph,
        SingleModuleGraphNode,
        binding_usage_info::{BindingUsageInfo, ModuleExportUsageInfo, SplitModuleRedirect},
        chunk_group_info::{ChunkGroupEntry, ChunkGroupId, ChunkGroupKey},
        side_effect_module_info::compute_side_effect_free_module_info,
        traced_di_graph::TracedDiGraph,
    },
    reference::ModuleReference,
    resolve::ExportUsage,
};

static PRINT_SPLIT_STATS: LazyLock<bool> = LazyLock::new(|| {
    std::env::var_os("TURBOPACK_PRINT_SPLIT_STATS").is_some_and(|v| v == "1" || v == "true")
});

#[inline]
fn bitset_is_empty(b: &Bitset) -> bool {
    b.count_ones() == 0
}

/// Which declarations of a splittable module use a given outgoing [`ModuleReference`].
#[derive(Clone, Debug, PartialEq, Eq, Hash, NonLocalValue, Encode, Decode)]
pub enum ImportDeclUsers {
    /// Needed during module initialization (always placed in the initialization part).
    Initialization,
    /// Only used by these declaration indices.
    Decls(Vec<u32>),
}

/// Lightweight statement/declaration dependency graph of a splittable module.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub struct DeclarationGraph {
    /// Total number of declaration/statement units (`0..decl_count`).
    pub decl_count: u32,
    /// For each declaration `d`, the local declarations `d` depends on.
    pub dependencies: Vec<Vec<u32>>,
    /// Public export name -> declaration index in `0..decl_count`.
    pub exports: Vec<(RcStr, u32)>,
    /// Declaration indices that must execute whenever the module is evaluated.
    pub initialization: Vec<u32>,
    /// Mapping from outgoing [`ModuleReference`]s to the declarations that use them.
    /// Any outgoing reference absent from this list is conservatively treated as `Initialization`.
    pub reference_users: Vec<(ResolvedVc<Box<dyn ModuleReference>>, ImportDeclUsers)>,
}

#[turbo_tasks::value(transparent)]
pub struct OptionDeclarationGraph(pub Option<ResolvedVc<DeclarationGraph>>);

/// Cross-part dependency from a consumer partition to an earlier provider partition
/// (`provider_partition < consumer_partition`).
#[turbo_tasks::task_input]
#[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub struct SplitPartLink {
    pub provider_partition: u32,
    pub evaluate: bool,
    pub imported_decls: Vec<u32>,
}

/// Specification for one partition to materialize from a [`SplittableModule`].
#[turbo_tasks::task_input]
#[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub struct SplitPartitionSpec {
    pub is_init: bool,
    pub decls: Vec<u32>,
    pub public_exports: Vec<RcStr>,
    pub internal_export_decls: Vec<u32>,
    pub external_references: Vec<ResolvedVc<Box<dyn ModuleReference>>>,
    pub part_links: Vec<SplitPartLink>,
}

/// Materialized split part returned by [`SplittableModule::split_module`].
#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub struct SplitPartOutput {
    pub module: ResolvedVc<Box<dyn Module>>,
    /// All export names (public + internal) used on this part.
    pub used_exports: AutoSet<RcStr>,
    /// Cross-part outgoing edges to earlier sibling parts `(RefData, provider_module)`.
    pub part_edges: Vec<(RefData, ResolvedVc<Box<dyn Module>>)>,
}

#[turbo_tasks::value(shared)]
pub struct SplitModuleParts {
    pub parts: Vec<SplitPartOutput>,
    /// Optional namespace re-export facade re-exporting all public exports from `parts` when at
    /// least one incoming edge demands the full module namespace (`ExportUsage::All`,
    /// `PartialNamespaceObject`, or `Passthrough`).
    pub all_facade: Option<SplitPartOutput>,
}

/// A [`Module`] that can be split on demand into multiple part modules according to chunk-group
/// export demand.
#[turbo_tasks::value_trait]
pub trait SplittableModule: Module {
    /// Returns the declaration dependency graph if this module can be safely split.
    #[turbo_tasks::function]
    fn declaration_graph(self: Vc<Self>) -> Vc<OptionDeclarationGraph>;

    /// Materializes the requested partitions (ordered provider-first so cross-part links are
    /// strictly acyclic), plus an optional namespace re-export facade when `create_all_facade` is
    /// true.
    #[turbo_tasks::function]
    fn split_module(
        self: Vc<Self>,
        partitions: Vec<SplitPartitionSpec>,
        create_all_facade: bool,
    ) -> Vc<SplitModuleParts>;
}

#[turbo_tasks::value(shared)]
enum SplitModuleGraphOutput {
    Unchanged,
    Split {
        /// Per-layer rewritten graph (`None` when a layer had no splits and no edges targeting a
        /// split module, so the original layer cell is reused verbatim).
        graphs: Vec<Option<ResolvedVc<SingleModuleGraph>>>,
        binding_usage: ResolvedVc<BindingUsageInfo>,
    },
}

/// Demand-driven module splitting pass.
///
/// Runs after [`compute_binding_usage_info`](crate::module_graph::binding_usage_info::compute_binding_usage_info)
/// and only splits modules whose live declarations partition into `>= 2` distinct chunk-group
/// demand sets. Returns the (possibly rewritten) [`ModuleGraph`] and [`BindingUsageInfo`].
pub fn split_module_graph(
    input_graphs: Vec<OperationVc<SingleModuleGraph>>,
    graph: OperationVc<ModuleGraph>,
    binding_usage: OperationVc<BindingUsageInfo>,
) -> (OperationVc<ModuleGraph>, OperationVc<BindingUsageInfo>) {
    let (_, rewritten_graph, rewritten_binding_usage) =
        split_module_graph_layers(input_graphs, graph, binding_usage);
    (rewritten_graph, rewritten_binding_usage)
}

/// Same as [`split_module_graph`], also returning the individual rewritten
/// [`SingleModuleGraph`] layers so callers (e.g. Next.js `base` + `full` graphs) can share the
/// exact split layer 0 without running two split passes.
pub fn split_module_graph_layers(
    input_graphs: Vec<OperationVc<SingleModuleGraph>>,
    graph: OperationVc<ModuleGraph>,
    binding_usage: OperationVc<BindingUsageInfo>,
) -> (
    Vec<OperationVc<SingleModuleGraph>>,
    OperationVc<ModuleGraph>,
    OperationVc<BindingUsageInfo>,
) {
    let split_op = compute_split_module_graph(graph, binding_usage);
    let rewritten_graphs: Vec<_> = input_graphs
        .into_iter()
        .enumerate()
        .map(|(idx, orig)| split_single_module_graph_layer(split_op, orig, idx))
        .collect();
    let rewritten_binding_usage = split_binding_usage_layer(split_op, binding_usage);
    let rewritten_graph =
        ModuleGraph::from_graphs(rewritten_graphs.clone(), Some(rewritten_binding_usage));
    (rewritten_graphs, rewritten_graph, rewritten_binding_usage)
}

#[turbo_tasks::function(operation)]
async fn split_single_module_graph_layer(
    split: OperationVc<SplitModuleGraphOutput>,
    original: OperationVc<SingleModuleGraph>,
    layer_idx: usize,
) -> Result<Vc<SingleModuleGraph>> {
    match &*split.connect().await? {
        SplitModuleGraphOutput::Unchanged => Ok(original.connect()),
        SplitModuleGraphOutput::Split { graphs, .. } => {
            let maybe_graph = graphs
                .get(layer_idx)
                .context("split graph layer index out of bounds")?;
            match maybe_graph {
                Some(graph) => Ok(**graph),
                None => Ok(original.connect()),
            }
        }
    }
}

#[turbo_tasks::function(operation)]
async fn split_binding_usage_layer(
    split: OperationVc<SplitModuleGraphOutput>,
    original: OperationVc<BindingUsageInfo>,
) -> Result<Vc<BindingUsageInfo>> {
    match &*split.connect().await? {
        SplitModuleGraphOutput::Unchanged => Ok(original.connect()),
        SplitModuleGraphOutput::Split { binding_usage, .. } => Ok(**binding_usage),
    }
}

struct SplitRecord {
    parts: Vec<SplitPartOutput>,
    all_part: Option<SplitPartOutput>,
    part_demands: Vec<Bitset>,
    /// Inverted index from each external reference to the partition indices that use it.
    ref_to_parts: FxHashMap<ResolvedVc<Box<dyn ModuleReference>>, Vec<usize>>,
    init_part: Option<ResolvedVc<Box<dyn Module>>>,
    export_parts: FxHashMap<RcStr, ResolvedVc<Box<dyn Module>>>,
}

impl SplitRecord {
    /// Returns the union of chunk-group bitsets of all partitions of this split module that own
    /// `reference`.
    fn demand_for_reference(&self, reference: &ResolvedVc<Box<dyn ModuleReference>>) -> Bitset {
        let mut bs = Bitset::new();
        if let Some(part_indices) = self.ref_to_parts.get(reference) {
            for &p_idx in part_indices {
                bs |= &self.part_demands[p_idx];
            }
        }
        bs
    }
}

fn entry_to_chunk_group_key(
    entry: &ChunkGroupEntry,
    chunk_groups: &mut FxIndexSet<ChunkGroupKey>,
) -> ChunkGroupKey {
    match entry {
        ChunkGroupEntry::Entry { modules, .. } => ChunkGroupKey::Entry(modules.clone()),
        ChunkGroupEntry::Async(m) => ChunkGroupKey::Async(*m),
        ChunkGroupEntry::Isolated(m) => ChunkGroupKey::Isolated(*m),
        ChunkGroupEntry::Shared(m) => ChunkGroupKey::Shared(*m),
        ChunkGroupEntry::SharedMultiple(ms) => ChunkGroupKey::SharedMultiple(ms.clone()),
        ChunkGroupEntry::IsolatedMerged {
            parent, merge_tag, ..
        } => {
            let parent_key = entry_to_chunk_group_key(parent, chunk_groups);
            let (parent_idx, _) = chunk_groups.insert_full(parent_key);
            ChunkGroupKey::IsolatedMerged {
                parent: ChunkGroupId::from(parent_idx),
                merge_tag: merge_tag.clone(),
            }
        }
        ChunkGroupEntry::SharedMerged {
            parent, merge_tag, ..
        } => {
            let parent_key = entry_to_chunk_group_key(parent, chunk_groups);
            let (parent_idx, _) = chunk_groups.insert_full(parent_key);
            ChunkGroupKey::SharedMerged {
                parent: ChunkGroupId::from(parent_idx),
                merge_tag: merge_tag.clone(),
            }
        }
    }
}

/// Propagate chunk groups across a single edge `(parent_groups, ref_data, target_module)` into
/// `target_groups`. Returns true if `target_groups` changed.
fn propagate_edge_groups(
    parent_groups: &Bitset,
    ref_data: &RefData,
    target_module: ResolvedVc<Box<dyn Module>>,
    chunk_groups: &mut FxIndexSet<ChunkGroupKey>,
    target_groups: &mut Bitset,
) -> bool {
    match &ref_data.chunking_type {
        ChunkingType::Parallel { .. } => target_groups.union_with(parent_groups),
        ChunkingType::Async => {
            let (idx, _) = chunk_groups.insert_full(ChunkGroupKey::Async(target_module));
            target_groups.insert(idx as u32)
        }
        ChunkingType::Isolated {
            merge_tag: None, ..
        } => {
            let (idx, _) = chunk_groups.insert_full(ChunkGroupKey::Isolated(target_module));
            target_groups.insert(idx as u32)
        }
        ChunkingType::Worker { .. } => {
            let (idx, _) = chunk_groups.insert_full(ChunkGroupKey::Worker(target_module));
            target_groups.insert(idx as u32)
        }
        ChunkingType::Shared {
            merge_tag: None, ..
        } => {
            let (idx, _) = chunk_groups.insert_full(ChunkGroupKey::Shared(target_module));
            target_groups.insert(idx as u32)
        }
        ChunkingType::Isolated {
            merge_tag: Some(merge_tag),
            ..
        } => {
            let mut changed = false;
            for p in parent_groups.iter() {
                let (idx, _) = chunk_groups.insert_full(ChunkGroupKey::IsolatedMerged {
                    parent: ChunkGroupId::from(p as usize),
                    merge_tag: merge_tag.clone(),
                });
                changed |= target_groups.insert(idx as u32);
            }
            changed
        }
        ChunkingType::Shared {
            merge_tag: Some(merge_tag),
            ..
        } => {
            let mut changed = false;
            for p in parent_groups.iter() {
                let (idx, _) = chunk_groups.insert_full(ChunkGroupKey::SharedMerged {
                    parent: ChunkGroupId::from(p as usize),
                    merge_tag: merge_tag.clone(),
                });
                changed |= target_groups.insert(idx as u32);
            }
            changed
        }
        ChunkingType::Traced { .. } | ChunkingType::Collected { .. } => false,
        ChunkingType::Emitted { .. } => {
            let (idx, _) = chunk_groups.insert_full(ChunkGroupKey::Collected(target_module));
            target_groups.insert(idx as u32)
        }
        ChunkingType::PerEntry => target_groups.union_with(parent_groups),
    }
}

/// Iterative Tarjan's strongly connected components algorithm.
/// Returns SCCs in reverse topological order (targets before sources).
fn compute_sccs(node_count: usize, out_edges: &[Vec<(usize, RefData)>]) -> Vec<Vec<usize>> {
    let mut index_counter = 0u32;
    let mut indices = vec![u32::MAX; node_count];
    let mut lowlinks = vec![0u32; node_count];
    let mut on_stack = vec![false; node_count];
    let mut tarjan_stack = Vec::new();
    let mut sccs = Vec::new();

    // DFS frames: (node, next_edge_index)
    let mut call_stack: Vec<(usize, usize)> = Vec::new();

    for start in 0..node_count {
        if indices[start] != u32::MAX {
            continue;
        }
        indices[start] = index_counter;
        lowlinks[start] = index_counter;
        index_counter += 1;
        tarjan_stack.push(start);
        on_stack[start] = true;
        call_stack.push((start, 0));

        while let Some((v, edge_idx)) = call_stack.last_mut() {
            let v = *v;
            if *edge_idx < out_edges[v].len() {
                let w = out_edges[v][*edge_idx].0;
                *edge_idx += 1;
                if indices[w] == u32::MAX {
                    indices[w] = index_counter;
                    lowlinks[w] = index_counter;
                    index_counter += 1;
                    tarjan_stack.push(w);
                    on_stack[w] = true;
                    call_stack.push((w, 0));
                } else if on_stack[w] {
                    lowlinks[v] = lowlinks[v].min(indices[w]);
                }
            } else {
                call_stack.pop();
                if let Some(&(parent, _)) = call_stack.last() {
                    lowlinks[parent] = lowlinks[parent].min(lowlinks[v]);
                }
                if lowlinks[v] == indices[v] {
                    let mut scc = Vec::new();
                    while let Some(w) = tarjan_stack.pop() {
                        on_stack[w] = false;
                        scc.push(w);
                        if w == v {
                            break;
                        }
                    }
                    sccs.push(scc);
                }
            }
        }
    }

    sccs
}

#[turbo_tasks::function(operation)]
async fn compute_split_module_graph(
    graph_op: OperationVc<ModuleGraph>,
    binding_usage_op: OperationVc<BindingUsageInfo>,
) -> Result<Vc<SplitModuleGraphOutput>> {
    let span_outer = tracing::info_span!(
        "split module graph",
        candidates = tracing::field::Empty,
        analyzed = tracing::field::Empty,
        split_modules = tracing::field::Empty,
        created_parts = tracing::field::Empty,
    );
    let span = span_outer.clone();

    async move {
        let graph = graph_op.connect();
        let graph_ref = graph.await?;
        let binding_usage = binding_usage_op.connect().await?;

        // Collect all `traced_modules`, direct sources of `ChunkingType::Traced` edges, AND the
        // entire transitive subgraph reachable from `traced_modules` and `ChunkingType::Traced`
        // targets so NFT/traced modules and edges are preserved intact without dropping traced
        // files.
        let mut traced_roots: FxHashSet<ResolvedVc<Box<dyn Module>>> = FxHashSet::default();
        let mut traced_bfs: std::collections::VecDeque<ResolvedVc<Box<dyn Module>>> =
            std::collections::VecDeque::new();
        for g in &graph_ref.graphs {
            for &m in &g.entries.traced_modules {
                if traced_roots.insert(m) {
                    traced_bfs.push_back(m);
                }
            }
            for edge in g.graph.edge_references() {
                if matches!(edge.weight().chunking_type, ChunkingType::Traced { .. }) {
                    traced_roots.insert(g.graph[edge.source()].module());
                    let target = g.graph[edge.target()].module();
                    if traced_roots.insert(target) {
                        traced_bfs.push_back(target);
                    }
                }
            }
        }
        while let Some(m) = traced_bfs.pop_front() {
            if let Ok(entry_idx) = graph_ref.get_entry(m) {
                for (_, target_idx) in
                    graph_ref.iter_graphs_neighbors_rev(entry_idx, Direction::Outgoing, true, true)
                {
                    if let Ok(target_node) = graph_ref.get_node(target_idx) {
                        let target_mod = target_node.module();
                        if traced_roots.insert(target_mod) {
                            traced_bfs.push_back(target_mod);
                        }
                    }
                }
            }
        }

        let t_start = std::time::Instant::now();
        let (
            unused_references,
            used_exports_map,
            export_circuit_breakers,
            partial_namespace_modules,
            side_effect_free_modules,
            async_module_info,
        ) = futures::try_join!(
            binding_usage.unused_references.into_future(),
            binding_usage.used_exports.into_future(),
            binding_usage.export_circuit_breakers.into_future(),
            binding_usage.partial_namespace_modules.into_future(),
            compute_side_effect_free_module_info(graph).into_future(),
            graph.async_module_info().into_future(),
        )?;
        let t_meta = t_start.elapsed();

        // Step 1: Collect reachable dense node set from all chunk group entries (skipping unused
        // and traced edges, matching `compute_chunk_group_info`).
        let mut node_to_module: Vec<ResolvedVc<Box<dyn Module>>> = Vec::new();
        let mut module_to_node: FxHashMap<ResolvedVc<Box<dyn Module>>, usize> =
            FxHashMap::default();
        let mut out_edges: Vec<Vec<(usize, RefData)>> = Vec::new();
        let mut in_edges: Vec<Vec<(usize, RefData)>> = Vec::new();
        let mut is_root: Vec<bool> = Vec::new();
        let mut has_self_edge: Vec<bool> = Vec::new();

        let intern_node = |m: ResolvedVc<Box<dyn Module>>,
                           node_to_module: &mut Vec<ResolvedVc<Box<dyn Module>>>,
                           module_to_node: &mut FxHashMap<ResolvedVc<Box<dyn Module>>, usize>,
                           out_edges: &mut Vec<Vec<(usize, RefData)>>,
                           in_edges: &mut Vec<Vec<(usize, RefData)>>,
                           is_root: &mut Vec<bool>,
                           has_self_edge: &mut Vec<bool>|
         -> usize {
            if let Some(&idx) = module_to_node.get(&m) {
                idx
            } else {
                let idx = node_to_module.len();
                node_to_module.push(m);
                module_to_node.insert(m, idx);
                out_edges.push(Vec::new());
                in_edges.push(Vec::new());
                is_root.push(false);
                has_self_edge.push(false);
                idx
            }
        };

        let mut chunk_groups: FxIndexSet<ChunkGroupKey> = FxIndexSet::default();
        let mut initial_entry_groups: Vec<(usize, u32)> = Vec::new();
        let mut bfs_queue = std::collections::VecDeque::new();
        let mut expanded: FxHashSet<usize> = FxHashSet::default();

        for entry in graph_ref.all_chunk_group_entries() {
            let key = entry_to_chunk_group_key(entry, &mut chunk_groups);
            let (cg_idx, _) = chunk_groups.insert_full(key);
            for m in entry.entries() {
                let idx = intern_node(
                    m,
                    &mut node_to_module,
                    &mut module_to_node,
                    &mut out_edges,
                    &mut in_edges,
                    &mut is_root,
                    &mut has_self_edge,
                );
                is_root[idx] = true;
                initial_entry_groups.push((idx, cg_idx as u32));
                if expanded.insert(idx) {
                    bfs_queue.push_back(idx);
                }
            }
        }

        while let Some(u) = bfs_queue.pop_front() {
            let module = node_to_module[u];
            let entry_idx = graph_ref.get_entry(module)?;
            // `iter_graphs_neighbors_rev` yields outgoing edges in reverse insertion order;
            // reverse once to get forward source order.
            let mut forward_edges: Vec<(ResolvedVc<Box<dyn Module>>, RefData)> = Vec::new();
            for (edge_idx, target_idx) in
                graph_ref.iter_graphs_neighbors_rev(entry_idx, Direction::Outgoing, false, false)
            {
                let ref_data = graph_ref.get_edge(edge_idx)?.clone();
                let target_mod = graph_ref.get_node(target_idx)?.module();
                forward_edges.push((target_mod, ref_data));
            }
            forward_edges.reverse();

            for (target_mod, ref_data) in forward_edges {
                let v = intern_node(
                    target_mod,
                    &mut node_to_module,
                    &mut module_to_node,
                    &mut out_edges,
                    &mut in_edges,
                    &mut is_root,
                    &mut has_self_edge,
                );
                if !ref_data.chunking_type.is_parallel() {
                    is_root[v] = true;
                }
                if v == u {
                    has_self_edge[u] = true;
                }
                out_edges[u].push((v, ref_data.clone()));
                in_edges[v].push((u, ref_data));
                if expanded.insert(v) {
                    bfs_queue.push_back(v);
                }
            }
        }

        let node_count = node_to_module.len();
        if node_count == 0 {
            return Ok(SplitModuleGraphOutput::Unchanged.cell());
        }

        // Step 2: Compute SCCs in reverse topological order (targets before sources) and group them
        // into topological waves so independent modules at the same DAG depth can be analyzed and
        // split in parallel across all cores.
        let sccs = compute_sccs(node_count, &out_edges);
        let scc_count = sccs.len();
        let mut node_to_scc = vec![0usize; node_count];
        for (scc_idx, scc) in sccs.iter().enumerate() {
            for &u in scc {
                node_to_scc[u] = scc_idx;
            }
        }
        let mut scc_level = vec![0usize; scc_count];
        let mut max_level = 0usize;
        for scc_idx in (0..scc_count).rev() {
            let mut lvl = 0usize;
            for &u in &sccs[scc_idx] {
                for &(parent, _) in &in_edges[u] {
                    let parent_scc = node_to_scc[parent];
                    if parent_scc != scc_idx {
                        lvl = lvl.max(scc_level[parent_scc] + 1);
                    }
                }
            }
            scc_level[scc_idx] = lvl;
            max_level = max_level.max(lvl);
        }
        let mut waves: Vec<Vec<usize>> = vec![Vec::new(); max_level + 1];
        for scc_idx in (0..scc_count).rev() {
            waves[scc_level[scc_idx]].push(scc_idx);
        }
        let t_scc = t_start.elapsed();

        // Step 3: Propagate chunk-group bitsets wave by wave in topological order, analyzing and
        // splitting eligible singleton modules in each wave in parallel.
        let mut node_groups = vec![Bitset::new(); node_count];
        for (idx, cg_idx) in initial_entry_groups {
            node_groups[idx].insert(cg_idx);
        }

        let mut splits: FxHashMap<ResolvedVc<Box<dyn Module>>, SplitRecord> = FxHashMap::default();
        let mut split_by_node: FxHashMap<usize, ResolvedVc<Box<dyn Module>>> = FxHashMap::default();
        let mut candidate_count = 0usize;
        let mut analyzed_count = 0usize;
        let mut created_parts_count = 0usize;

        struct WaveCandidate {
            u: usize,
            module: ResolvedVc<Box<dyn Module>>,
            splittable: ResolvedVc<Box<dyn SplittableModule>>,
            export_demand: FxHashMap<RcStr, Bitset>,
            eval_demand: Bitset,
            all_demand: Bitset,
            total_demand: Bitset,
        }

        let is_merged_chunking_type = |ct: &ChunkingType| {
            matches!(
                ct,
                ChunkingType::Isolated {
                    merge_tag: Some(_),
                    ..
                } | ChunkingType::Shared {
                    merge_tag: Some(_),
                    ..
                }
            )
        };

        for wave in &waves {
            let mut wave_singletons: Vec<usize> = Vec::new();
            let mut wave_candidates: Vec<WaveCandidate> = Vec::new();

            for &scc_idx in wave {
                let scc = &sccs[scc_idx];
                if scc.len() > 1 {
                    let scc_set: FxHashSet<usize> = scc.iter().copied().collect();
                    // Phase 1: Propagate all non-merged intra-SCC edges (`Parallel`, `PerEntry`,
                    // `Async`, `Isolated(None)`, `Worker`, `Shared(None)`, `Emitted`) to fixed
                    // point. Every key added is drawn from a finite set so this always terminates.
                    let propagate_non_merged_fixed_point =
                        |chunk_groups: &mut FxIndexSet<ChunkGroupKey>,
                         node_groups: &mut [Bitset]| {
                            let mut changed = true;
                            while changed {
                                changed = false;
                                for &u in scc {
                                    let parent_groups = node_groups[u].clone();
                                    for (v, ref_data) in &out_edges[u] {
                                        if scc_set.contains(v)
                                            && !is_merged_chunking_type(&ref_data.chunking_type)
                                        {
                                            changed |= propagate_edge_groups(
                                                &parent_groups,
                                                ref_data,
                                                node_to_module[*v],
                                                chunk_groups,
                                                &mut node_groups[*v],
                                            );
                                        }
                                    }
                                }
                            }
                        };

                    propagate_non_merged_fixed_point(&mut chunk_groups, &mut node_groups);

                    // Phase 2: Propagate merged intra-SCC edges (`IsolatedMerged` / `SharedMerged`)
                    // at most once so cyclic merged edges cannot nest parent IDs unboundedly. If
                    // any changed, re-run Phase 1 so the new groups reach every node in the SCC.
                    let mut merged_changed = false;
                    let scc_snapshots: Vec<(usize, Bitset)> =
                        scc.iter().map(|&u| (u, node_groups[u].clone())).collect();
                    for (u, parent_groups) in scc_snapshots {
                        for (v, ref_data) in &out_edges[u] {
                            if scc_set.contains(v)
                                && is_merged_chunking_type(&ref_data.chunking_type)
                            {
                                merged_changed |= propagate_edge_groups(
                                    &parent_groups,
                                    ref_data,
                                    node_to_module[*v],
                                    &mut chunk_groups,
                                    &mut node_groups[*v],
                                );
                            }
                        }
                    }
                    if merged_changed {
                        propagate_non_merged_fixed_point(&mut chunk_groups, &mut node_groups);
                    }

                    // Phase 3: Now that every node in the SCC has its converged bitset, propagate
                    // all outgoing edges leaving the SCC.
                    for &u in scc {
                        let parent_groups = node_groups[u].clone();
                        for (v, ref_data) in &out_edges[u] {
                            if !scc_set.contains(v) {
                                propagate_edge_groups(
                                    &parent_groups,
                                    ref_data,
                                    node_to_module[*v],
                                    &mut chunk_groups,
                                    &mut node_groups[*v],
                                );
                            }
                        }
                    }
                    continue;
                }

                let u = scc[0];
                wave_singletons.push(u);
                let module = node_to_module[u];

                // Pure in-memory pre-filters before any async turbo-task calls.
                // Allow 1-export modules too: if `eval_demand` is strictly wider than the single
                // export's demand (e.g. a default-exported module evaluated via a non-sideEffect-
                // free barrel on all routes, whose export is only used on one route), splitting
                // separates the tiny init/eval part from the export body.
                let has_splittable_usage = match used_exports_map.get(&module) {
                    Some(ModuleExportUsageInfo::Exports(names)) => !names.is_empty(),
                    Some(ModuleExportUsageInfo::All) => true,
                    _ => false,
                };
                if !is_root[u]
                    && !has_self_edge[u]
                    && !traced_roots.contains(&module)
                    && node_groups[u].count_ones() >= 2
                    && !export_circuit_breakers.contains(&module)
                    && !async_module_info.contains(&module)
                    && has_splittable_usage
                    && let Some(splittable) =
                        ResolvedVc::try_sidecast::<Box<dyn SplittableModule>>(module)
                    && !in_edges[u].is_empty()
                    && in_edges[u].iter().all(|(_, r)| {
                        r.chunking_type.is_parallel()
                            && match r.binding_usage.export {
                                ExportUsage::Named(_)
                                | ExportUsage::All
                                | ExportUsage::PartialNamespaceObject(_)
                                | ExportUsage::Passthrough { .. } => true,
                                ExportUsage::Evaluation => !r.binding_usage.required,
                            }
                    })
                {
                    // Compute per-export, namespace (`All`), and evaluation chunk-group demand from
                    // incoming edges BEFORE awaiting `supports_split_module_redirect` or
                    // `declaration_graph`.
                    let mut export_demand: FxHashMap<RcStr, Bitset> = FxHashMap::default();
                    let mut eval_demand = Bitset::new();
                    let mut all_demand = Bitset::new();
                    let mut total_demand = Bitset::new();

                    for (parent, ref_data) in &in_edges[u] {
                        let edge_bs = if let Some(&parent_mod) = split_by_node.get(parent) {
                            splits
                                .get(&parent_mod)
                                .context("missing split record for split parent node")?
                                .demand_for_reference(&ref_data.reference)
                        } else {
                            node_groups[*parent].clone()
                        };
                        if bitset_is_empty(&edge_bs) {
                            continue;
                        }
                        total_demand |= &edge_bs;
                        match &ref_data.binding_usage.export {
                            ExportUsage::Named(name) => {
                                *export_demand.entry(name.clone()).or_default() |= &edge_bs;
                            }
                            ExportUsage::Evaluation => {
                                eval_demand |= &edge_bs;
                            }
                            ExportUsage::All
                            | ExportUsage::PartialNamespaceObject(_)
                            | ExportUsage::Passthrough { .. } => {
                                all_demand |= &edge_bs;
                            }
                        }
                    }

                    // Only proceed if live exports (or evaluation vs exports) actually have >= 2
                    // distinct non-empty chunk-group bitsets!
                    let has_distinct_demands = {
                        let has_all = !bitset_is_empty(&all_demand);
                        let mut first: Option<Bitset> = has_all.then(|| all_demand.clone());
                        let mut distinct = false;
                        for bs in export_demand.values() {
                            if bitset_is_empty(bs) {
                                continue;
                            }
                            let eff = if has_all {
                                let mut e = bs.clone();
                                e |= &all_demand;
                                e
                            } else {
                                bs.clone()
                            };
                            match &first {
                                None => first = Some(eff),
                                Some(f) if f != &eff => {
                                    distinct = true;
                                    break;
                                }
                                _ => {}
                            }
                        }
                        if !distinct
                            && !bitset_is_empty(&eval_demand)
                            && let Some(f) = &first
                            && f != &total_demand
                        {
                            distinct = true;
                        }
                        distinct
                    };

                    if has_distinct_demands && !bitset_is_empty(&total_demand) {
                        wave_candidates.push(WaveCandidate {
                            u,
                            module,
                            splittable,
                            export_demand,
                            eval_demand,
                            all_demand,
                            total_demand,
                        });
                    }
                }
            }

            // Process all independent candidates in this wave concurrently!
            let mut split_nodes_in_wave: FxHashSet<usize> = FxHashSet::default();
            if !wave_candidates.is_empty() {
                candidate_count += wave_candidates.len();

                // Parallel Batch 1: verify incoming references support split redirection.
                let redirectable_flags = wave_candidates
                    .iter()
                    .map(|cand| {
                        let incoming = &in_edges[cand.u];
                        async move {
                            let checks = incoming
                                .iter()
                                .map(|(_, r)| async move {
                                    Ok(r.reference
                                        .into_trait_ref()
                                        .await?
                                        .supports_split_module_redirect())
                                })
                                .try_join()
                                .await?;
                            Ok::<bool, anyhow::Error>(checks.into_iter().all(|ok| ok))
                        }
                    })
                    .try_join()
                    .await?;

                let redirectable_cands: Vec<WaveCandidate> = wave_candidates
                    .into_iter()
                    .zip(redirectable_flags)
                    .filter_map(|(cand, ok)| ok.then_some(cand))
                    .collect();

                // Parallel Batch 2: lazily compute `declaration_graph()` for all redirectable
                // candidates in this wave concurrently.
                let decl_graphs = redirectable_cands
                    .iter()
                    .map(|cand| async move { Ok(*cand.splittable.declaration_graph().await?) })
                    .try_join()
                    .await?;

                let analyzable_cands: Vec<(WaveCandidate, ResolvedVc<DeclarationGraph>)> =
                    redirectable_cands
                        .into_iter()
                        .zip(decl_graphs)
                        .filter_map(|(cand, dg)| dg.map(|dg| (cand, dg)))
                        .collect();

                analyzed_count += analyzable_cands.len();

                // Parallel Batch 3: partition and materialize split parts concurrently.
                let split_results = analyzable_cands
                    .iter()
                    .map(|(cand, decl_graph_vc)| {
                        let out = &out_edges[cand.u];
                        let node_to_module_ref = &node_to_module;
                        let sef_ref = &side_effect_free_modules;
                        let unused_ref = &unused_references;
                        async move {
                            let decl_graph = decl_graph_vc.await?;
                            try_partition_and_split(
                                cand.splittable,
                                &decl_graph,
                                out,
                                node_to_module_ref,
                                sef_ref,
                                unused_ref,
                                &cand.export_demand,
                                &cand.eval_demand,
                                &cand.all_demand,
                                &cand.total_demand,
                            )
                            .await
                        }
                    })
                    .try_join()
                    .await?;

                for ((cand, _), maybe_record) in analyzable_cands.into_iter().zip(split_results) {
                    if let Some(record) = maybe_record {
                        // Propagate each part's narrower demand to its external targets in
                        // O(E_out).
                        let u = cand.u;
                        for (v, ref_data) in &out_edges[u] {
                            let Some(part_indices) = record.ref_to_parts.get(&ref_data.reference)
                            else {
                                continue;
                            };
                            for &p_idx in part_indices {
                                propagate_edge_groups(
                                    &record.part_demands[p_idx],
                                    ref_data,
                                    node_to_module[*v],
                                    &mut chunk_groups,
                                    &mut node_groups[*v],
                                );
                            }
                        }

                        created_parts_count += record.parts.len();
                        splits.insert(cand.module, record);
                        split_by_node.insert(u, cand.module);
                        split_nodes_in_wave.insert(u);
                    }
                }
            }

            // Propagate unsplit singletons in this wave.
            for u in wave_singletons {
                if split_nodes_in_wave.contains(&u) {
                    continue;
                }
                let parent_groups = node_groups[u].clone();
                for (v, ref_data) in &out_edges[u] {
                    propagate_edge_groups(
                        &parent_groups,
                        ref_data,
                        node_to_module[*v],
                        &mut chunk_groups,
                        &mut node_groups[*v],
                    );
                }
            }
        }
        let t_waves = t_start.elapsed();

        span.record("candidates", candidate_count);
        span.record("analyzed", analyzed_count);
        span.record("split_modules", splits.len());
        span.record("created_parts", created_parts_count);

        if *PRINT_SPLIT_STATS {
            eprintln!(
                "[turbopack-split] nodes={node_count} waves={} candidates={candidate_count} \
                 analyzed={analyzed_count} split_modules={} created_parts={created_parts_count} \
                 meta={:.0}ms scc={:.0}ms waves_t={:.0}ms",
                waves.len(),
                splits.len(),
                t_meta.as_secs_f64() * 1000.0,
                (t_scc - t_meta).as_secs_f64() * 1000.0,
                (t_waves - t_scc).as_secs_f64() * 1000.0,
            );
        }

        if splits.is_empty() {
            return Ok(SplitModuleGraphOutput::Unchanged.cell());
        }

        // Step 4: Rewrite `SingleModuleGraph` layers and `BindingUsageInfo`.
        let (rewritten_graphs, rewritten_binding_usage) = rewrite_graphs_and_binding_usage(
            &graph_ref,
            &binding_usage,
            &partial_namespace_modules,
            &splits,
        )
        .await?;
        if *PRINT_SPLIT_STATS {
            let t_total = t_start.elapsed();
            eprintln!(
                "[turbopack-split] rewrite={:.0}ms total={:.0}ms",
                (t_total - t_waves).as_secs_f64() * 1000.0,
                t_total.as_secs_f64() * 1000.0,
            );
        }

        Ok(SplitModuleGraphOutput::Split {
            graphs: rewritten_graphs,
            binding_usage: rewritten_binding_usage,
        }
        .cell())
    }
    .instrument(span_outer)
    .await
}

type UnusedReferencesMap =
    FxHashMap<ResolvedVc<Box<dyn ModuleReference>>, FxHashSet<ResolvedVc<Box<dyn Module>>>>;

#[allow(clippy::too_many_arguments)]
async fn try_partition_and_split(
    splittable: ResolvedVc<Box<dyn SplittableModule>>,
    decl_graph: &DeclarationGraph,
    out_edges: &[(usize, RefData)],
    node_to_module: &[ResolvedVc<Box<dyn Module>>],
    side_effect_free_modules: &FxHashSet<ResolvedVc<Box<dyn Module>>>,
    unused_references: &UnusedReferencesMap,
    export_demand: &FxHashMap<RcStr, Bitset>,
    eval_demand: &Bitset,
    all_demand: &Bitset,
    total_demand: &Bitset,
) -> Result<Option<SplitRecord>> {
    let decl_count = decl_graph.decl_count as usize;
    if decl_count == 0 {
        return Ok(None);
    }

    let export_to_decl: FxHashMap<&RcStr, u32> = decl_graph
        .exports
        .iter()
        .map(|(name, decl)| (name, *decl))
        .collect();

    // Every live incoming named export must exist in `decl_graph.exports`.
    for name in export_demand.keys() {
        if !export_to_decl.contains_key(name) {
            return Ok(None);
        }
    }

    let ref_users_map: FxHashMap<ResolvedVc<Box<dyn ModuleReference>>, &ImportDeclUsers> =
        decl_graph
            .reference_users
            .iter()
            .map(|(r, u)| (*r, u))
            .collect();
    let out_edge_refs: FxHashSet<ResolvedVc<Box<dyn ModuleReference>>> =
        out_edges.iter().map(|(_, r)| r.reference).collect();

    // Determine whether this module requires an initialization part. Check `ref_users_map` FIRST
    // so localized `require('./plugin')` / `import('./polyfill')` calls inside specific
    // declarations (which carry `ExportUsage::Evaluation` with `ImportDeclUsers::Decls`) stay
    // attached to their declaring partition rather than forcing an `init` part.
    let mut has_init_external_edge = false;
    for (v, ref_data) in out_edges {
        match ref_users_map.get(&ref_data.reference) {
            Some(ImportDeclUsers::Decls(_)) => {}
            Some(ImportDeclUsers::Initialization) | None => {
                let target_mod = node_to_module[*v];
                let is_pure_eval = matches!(ref_data.binding_usage.export, ExportUsage::Evaluation)
                    && !ref_data.binding_usage.required
                    && side_effect_free_modules.contains(&target_mod);
                if !is_pure_eval {
                    has_init_external_edge = true;
                    break;
                }
            }
        }
    }
    // Also account for non-graph references (`External`, `Unresolvable`, etc.) recorded as
    // `Initialization` in `decl_graph.reference_users` that produced no `SingleModuleGraph` edges.
    if !has_init_external_edge {
        for (r, users) in &decl_graph.reference_users {
            if !out_edge_refs.contains(r)
                && !unused_references.contains_key(r)
                && matches!(users, ImportDeclUsers::Initialization)
            {
                has_init_external_edge = true;
                break;
            }
        }
    }
    let initializes = !decl_graph.initialization.is_empty() || has_init_external_edge;

    // Seed declaration demand bitsets.
    let mut decl_roots: Vec<Option<Bitset>> = vec![None; decl_count];
    let mut queue: Vec<usize> = Vec::new();

    for (name, demand) in export_demand {
        if bitset_is_empty(demand) {
            continue;
        }
        let d = export_to_decl[name] as usize;
        if d >= decl_count {
            return Ok(None);
        }
        let changed = match &mut decl_roots[d] {
            Some(existing) => existing.union_with(demand),
            slot @ None => {
                *slot = Some(demand.clone());
                true
            }
        };
        if changed {
            queue.push(d);
        }
    }

    let needs_all_facade = !bitset_is_empty(all_demand);
    if needs_all_facade {
        for &d in export_to_decl.values() {
            let d = d as usize;
            if d >= decl_count {
                return Ok(None);
            }
            let changed = match &mut decl_roots[d] {
                Some(existing) => existing.union_with(all_demand),
                slot @ None => {
                    *slot = Some(all_demand.clone());
                    true
                }
            };
            if changed {
                queue.push(d);
            }
        }
    }

    if initializes {
        for &stmt in &decl_graph.initialization {
            let d = stmt as usize;
            if d >= decl_count {
                return Ok(None);
            }
            let changed = match &mut decl_roots[d] {
                Some(existing) => existing.union_with(total_demand),
                slot @ None => {
                    *slot = Some(total_demand.clone());
                    true
                }
            };
            if changed {
                queue.push(d);
            }
        }
    }

    // Fixed-point propagation along declaration dependencies.
    while let Some(d) = queue.pop() {
        let Some(src_bs) = decl_roots[d].clone() else {
            continue;
        };
        for &dep in &decl_graph.dependencies[d] {
            let dep = dep as usize;
            if dep >= decl_count {
                return Ok(None);
            }
            let changed = match &mut decl_roots[dep] {
                Some(existing) => existing.union_with(&src_bs),
                slot @ None => {
                    *slot = Some(src_bs.clone());
                    true
                }
            };
            if changed {
                queue.push(dep);
            }
        }
    }

    // Group live declarations and public exports by identical chunk-group demand bitset.
    #[derive(Default)]
    struct RawPartition {
        is_init: bool,
        decls: Vec<u32>,
        public_exports: Vec<RcStr>,
    }

    let mut by_bitset: FxIndexMap<Bitset, RawPartition> = FxIndexMap::default();

    if initializes {
        by_bitset.entry(total_demand.clone()).or_default().is_init = true;
    }

    for (d, roots) in decl_roots.iter().enumerate() {
        if let Some(bs) = roots
            && !bitset_is_empty(bs)
        {
            by_bitset
                .entry(bs.clone())
                .or_default()
                .decls
                .push(d as u32);
        }
    }

    for (name, &d) in &export_to_decl {
        if (needs_all_facade || export_demand.contains_key(*name))
            && let Some(bs) = &decl_roots[d as usize]
            && !bitset_is_empty(bs)
        {
            by_bitset
                .entry(bs.clone())
                .or_default()
                .public_exports
                .push((*name).clone());
        }
    }

    let drops_pure_eval = !initializes
        && by_bitset.len() == 1
        && !bitset_is_empty(eval_demand)
        && by_bitset.keys().next().is_some_and(|bs| bs != total_demand);
    if by_bitset.len() < 2 && !drops_pure_eval {
        return Ok(None);
    }

    // Sort partitions in strictly acyclic provider-first order:
    // largest chunk-group bitset first (init partition is always index 0), with deterministic
    // tie-breaking by declaration index and export name.
    let mut ordered: Vec<(Bitset, RawPartition)> = by_bitset.into_iter().collect();
    for (_, p) in &mut ordered {
        p.decls.sort_unstable();
        p.public_exports.sort();
    }
    ordered.sort_by(|(bs_a, a), (bs_b, b)| {
        Reverse(bs_a.count_ones())
            .cmp(&Reverse(bs_b.count_ones()))
            .then_with(|| (!a.is_init).cmp(&(!b.is_init)))
            .then_with(|| a.decls.first().cmp(&b.decls.first()))
            .then_with(|| a.public_exports.first().cmp(&b.public_exports.first()))
    });

    let part_count = ordered.len();
    let init_partition_idx = ordered.iter().position(|(_, p)| p.is_init);

    let mut decl_owner: Vec<Option<usize>> = vec![None; decl_count];
    for (p_idx, (_, p)) in ordered.iter().enumerate() {
        for &d in &p.decls {
            decl_owner[d as usize] = Some(p_idx);
        }
    }

    // Compute cross-part links and internal exports.
    let mut internal_exports: Vec<FxIndexSet<u32>> = vec![FxIndexSet::default(); part_count];
    let mut links: Vec<FxIndexMap<usize, (bool, FxIndexSet<u32>)>> =
        vec![FxIndexMap::default(); part_count];

    for (p_idx, (_, p)) in ordered.iter().enumerate() {
        // Every non-init part depends on the init part for evaluation ordering.
        if let Some(init_idx) = init_partition_idx
            && init_idx != p_idx
        {
            debug_assert!(init_idx < p_idx);
            links[p_idx].entry(init_idx).or_default().0 = true;
        }
        for &d in &p.decls {
            for &dep in &decl_graph.dependencies[d as usize] {
                if let Some(provider) = decl_owner[dep as usize]
                    && provider != p_idx
                {
                    // Strict subset inclusion of chunk-group bitsets guarantees provider < p_idx.
                    debug_assert!(
                        provider < p_idx,
                        "cross-part dependency violated topological order: {provider} >= {p_idx}"
                    );
                    if provider >= p_idx {
                        return Ok(None);
                    }
                    internal_exports[provider].insert(dep);
                    links[p_idx].entry(provider).or_default().1.insert(dep);
                }
            }
        }
    }

    // Distribute outgoing external references across partitions (preserving source order).
    let mut part_ext_refs_vec: Vec<Vec<ResolvedVc<Box<dyn ModuleReference>>>> =
        vec![Vec::new(); part_count];
    let mut part_ext_refs_set: Vec<FxHashSet<ResolvedVc<Box<dyn ModuleReference>>>> =
        vec![FxHashSet::default(); part_count];

    for (v, ref_data) in out_edges {
        match ref_users_map.get(&ref_data.reference) {
            Some(ImportDeclUsers::Decls(users)) => {
                for &d in users {
                    if let Some(owner) = decl_owner.get(d as usize).copied().flatten()
                        && part_ext_refs_set[owner].insert(ref_data.reference)
                    {
                        part_ext_refs_vec[owner].push(ref_data.reference);
                    }
                }
            }
            Some(ImportDeclUsers::Initialization) | None => {
                let target_mod = node_to_module[*v];
                let is_pure_eval = matches!(ref_data.binding_usage.export, ExportUsage::Evaluation)
                    && !ref_data.binding_usage.required
                    && side_effect_free_modules.contains(&target_mod);
                if is_pure_eval {
                    continue;
                }
                let init_idx =
                    init_partition_idx.context("expected init partition for init reference")?;
                if part_ext_refs_set[init_idx].insert(ref_data.reference) {
                    part_ext_refs_vec[init_idx].push(ref_data.reference);
                }
            }
        }
    }

    // Also distribute non-graph references (`External`, `Empty`, `Ignore`, `Unresolvable`) that
    // produced no `SingleModuleGraph` edges so split parts still run their code generation and
    // rewrite their ESM bindings.
    for (r, users) in &decl_graph.reference_users {
        if out_edge_refs.contains(r) || unused_references.contains_key(r) {
            continue;
        }
        match users {
            ImportDeclUsers::Decls(users) => {
                for &d in users {
                    if let Some(owner) = decl_owner.get(d as usize).copied().flatten()
                        && part_ext_refs_set[owner].insert(*r)
                    {
                        part_ext_refs_vec[owner].push(*r);
                    }
                }
            }
            ImportDeclUsers::Initialization => {
                let init_idx = init_partition_idx
                    .context("expected init partition for non-graph init reference")?;
                if part_ext_refs_set[init_idx].insert(*r) {
                    part_ext_refs_vec[init_idx].push(*r);
                }
            }
        }
    }

    // Build `SplitPartitionSpec`s and materialize parts.
    let mut specs = Vec::with_capacity(part_count);
    let mut part_demands = Vec::with_capacity(part_count);

    for (p_idx, (demand, p)) in ordered.into_iter().enumerate() {
        part_demands.push(demand);
        let mut internal_export_decls: Vec<u32> = internal_exports[p_idx].iter().copied().collect();
        internal_export_decls.sort_unstable();

        let mut part_links: Vec<SplitPartLink> = links[p_idx]
            .iter()
            .map(|(&provider, (evaluate, decls))| {
                let mut imported_decls: Vec<u32> = decls.iter().copied().collect();
                imported_decls.sort_unstable();
                SplitPartLink {
                    provider_partition: provider as u32,
                    evaluate: *evaluate,
                    imported_decls,
                }
            })
            .collect();
        part_links.sort_by_key(|l| l.provider_partition);

        specs.push(SplitPartitionSpec {
            is_init: p.is_init,
            decls: p.decls,
            public_exports: p.public_exports,
            internal_export_decls,
            external_references: std::mem::take(&mut part_ext_refs_vec[p_idx]),
            part_links,
        });
    }

    let split_parts = splittable
        .split_module(specs.clone(), needs_all_facade)
        .await?;

    if split_parts.parts.len() != part_count
        || (needs_all_facade && split_parts.all_facade.is_none())
    {
        return Ok(None);
    }

    let init_part = init_partition_idx.map(|idx| split_parts.parts[idx].module);
    let mut export_parts = FxHashMap::default();
    for (spec, part_out) in specs.iter().zip(&split_parts.parts) {
        for export_name in &spec.public_exports {
            export_parts.insert(export_name.clone(), part_out.module);
        }
    }

    let mut ref_to_parts: FxHashMap<ResolvedVc<Box<dyn ModuleReference>>, Vec<usize>> =
        FxHashMap::default();
    for (p_idx, ext_refs) in part_ext_refs_set.iter().enumerate() {
        for &r in ext_refs {
            ref_to_parts.entry(r).or_default().push(p_idx);
        }
    }

    Ok(Some(SplitRecord {
        parts: split_parts.parts.clone(),
        all_part: split_parts.all_facade.clone(),
        part_demands,
        ref_to_parts,
        init_part,
        export_parts,
    }))
}

/// Resolve an edge target through `splits`: returns `Some(new_target)` or `None` if this edge
/// should be dropped (either an evaluation edge to a pure split module with no init part, or a
/// dead edge from an unreachable module referencing an unexported/unused symbol of a split module).
fn resolve_edge_target(
    target: ResolvedVc<Box<dyn Module>>,
    export_usage: &ExportUsage,
    splits: &FxHashMap<ResolvedVc<Box<dyn Module>>, SplitRecord>,
) -> Option<ResolvedVc<Box<dyn Module>>> {
    let Some(record) = splits.get(&target) else {
        return Some(target);
    };
    match export_usage {
        ExportUsage::Named(name) => record.export_parts.get(name).copied(),
        ExportUsage::Evaluation => record.init_part,
        ExportUsage::All
        | ExportUsage::PartialNamespaceObject(_)
        | ExportUsage::Passthrough { .. } => record.all_part.as_ref().map(|p| p.module),
    }
}

async fn rewrite_graphs_and_binding_usage(
    graph_ref: &ModuleGraph,
    binding_usage: &BindingUsageInfo,
    orig_partial_ns_modules: &FxHashSet<ResolvedVc<Box<dyn Module>>>,
    splits: &FxHashMap<ResolvedVc<Box<dyn Module>>, SplitRecord>,
) -> Result<(
    Vec<Option<ResolvedVc<SingleModuleGraph>>>,
    ResolvedVc<BindingUsageInfo>,
)> {
    let include_ident_strings = graph_ref.graphs.iter().any(|g| g.ident_strings.is_some());
    let include_side_effects = graph_ref.graphs.iter().any(|g| g.side_effects.is_some());
    let include_mergeable = graph_ref.graphs.iter().any(|g| g.is_mergeable.is_some());

    // Pre-resolve column metadata for all newly materialized split parts in parallel.
    let all_new_parts: Vec<ResolvedVc<Box<dyn Module>>> = splits
        .values()
        .flat_map(|r| {
            r.parts
                .iter()
                .map(|p| p.module)
                .chain(r.all_part.iter().map(|p| p.module))
        })
        .collect();

    let false_vc = Vc::<bool>::default().to_resolved().await?;
    let resolved_meta = all_new_parts
        .iter()
        .map(async |&part| {
            let ident = part.ident().to_resolved().await?;
            let is_self_async = part.is_self_async().to_resolved().await?;
            let ident_string = if include_ident_strings {
                Some(part.ident_string().to_resolved().await?)
            } else {
                None
            };
            let side_effects = if include_side_effects {
                Some(part.side_effects().to_resolved().await?)
            } else {
                None
            };
            let is_mergeable = if include_mergeable {
                let m = if let Some(mergeable) =
                    ResolvedVc::try_sidecast::<Box<dyn MergeableModule>>(part)
                {
                    mergeable.is_mergeable().to_resolved().await?
                } else {
                    false_vc
                };
                Some(m)
            } else {
                None
            };
            Ok((
                part,
                (
                    ident,
                    is_self_async,
                    ident_string,
                    side_effects,
                    is_mergeable,
                ),
            ))
        })
        .try_join()
        .await?;

    let part_meta: FxHashMap<_, _> = resolved_meta.into_iter().collect();

    let orig_unused_edges = graph_ref.unused_references_edges.as_ref();
    let mut new_unused_edges: FxHashSet<GraphEdgeIndex> = FxHashSet::default();
    let mut new_node_idx: FxHashMap<ResolvedVc<Box<dyn Module>>, GraphNodeIndex> =
        FxHashMap::default();
    let mut rewritten_graphs: Vec<Option<ResolvedVc<SingleModuleGraph>>> =
        Vec::with_capacity(graph_ref.graphs.len());
    let mut any_earlier_rebuilt = false;

    for (graph_idx, orig_graph) in graph_ref.graphs.iter().enumerate() {
        let layer_has_split_or_ref = (0..orig_graph.graph.node_count())
            .any(|idx| splits.contains_key(&orig_graph.graph[NodeIndex::new(idx)].module()));
        if !layer_has_split_or_ref && !any_earlier_rebuilt {
            // Layer is completely untouched: record its unchanged node indices, preserve its
            // unused edges, and reuse the original `SingleModuleGraph` cell without cloning.
            for idx in 0..orig_graph.number_of_modules {
                let node_idx = NodeIndex::new(idx);
                new_node_idx.insert(
                    orig_graph.graph[node_idx].module(),
                    GraphNodeIndex {
                        graph_idx: graph_idx as u32,
                        node_idx,
                    },
                );
            }
            if let Some(orig_unused) = orig_unused_edges {
                for edge_key in orig_unused {
                    if edge_key.graph_idx == graph_idx as u32 {
                        new_unused_edges.insert(*edge_key);
                    }
                }
            }
            rewritten_graphs.push(None);
            continue;
        }
        any_earlier_rebuilt = true;

        let mut new_di: DiGraph<SingleModuleGraphNode, RefData> =
            DiGraph::with_capacity(orig_graph.graph.node_count(), orig_graph.graph.edge_count());
        let mut modules: FxHashMap<ResolvedVc<Box<dyn Module>>, NodeIndex> =
            FxHashMap::with_capacity_and_hasher(orig_graph.graph.node_count(), Default::default());
        let mut idents = Vec::with_capacity(orig_graph.idents.len());
        let mut is_self_async = Vec::with_capacity(orig_graph.is_self_async.len());
        let mut ident_strings = orig_graph
            .ident_strings
            .as_ref()
            .map(|v| Vec::with_capacity(v.len()));
        let mut side_effects = orig_graph
            .side_effects
            .as_ref()
            .map(|v| Vec::with_capacity(v.len()));
        let mut is_mergeable = orig_graph
            .is_mergeable
            .as_ref()
            .map(|v| Vec::with_capacity(v.len()));

        // Phase 1: Add all `Module` nodes (unsplit modules verbatim, split modules replaced by
        // their materialized parts) so `0..number_of_modules` lines up with the per-module columns.
        for orig_idx in 0..orig_graph.number_of_modules {
            let orig_node_idx = NodeIndex::new(orig_idx);
            let SingleModuleGraphNode::Module(module) = orig_graph.graph[orig_node_idx] else {
                unreachable!("0..number_of_modules are always Module nodes");
            };

            if let Some(record) = splits.get(&module) {
                for part_out in record.parts.iter().chain(record.all_part.iter()) {
                    let part = part_out.module;
                    let idx = new_di.add_node(SingleModuleGraphNode::Module(part));
                    modules.insert(part, idx);
                    new_node_idx.insert(
                        part,
                        GraphNodeIndex {
                            graph_idx: graph_idx as u32,
                            node_idx: idx,
                        },
                    );
                    let (id, isa, ids, se, im) = part_meta
                        .get(&part)
                        .context("missing pre-resolved metadata for split part")?;
                    idents.push(*id);
                    is_self_async.push(*isa);
                    if let Some(col) = &mut ident_strings {
                        col.push(ids.context("missing ident_string for split part")?);
                    }
                    if let Some(col) = &mut side_effects {
                        col.push(se.context("missing side_effects for split part")?);
                    }
                    if let Some(col) = &mut is_mergeable {
                        col.push(im.context("missing is_mergeable for split part")?);
                    }
                }
            } else {
                let idx = new_di.add_node(SingleModuleGraphNode::Module(module));
                modules.insert(module, idx);
                new_node_idx.insert(
                    module,
                    GraphNodeIndex {
                        graph_idx: graph_idx as u32,
                        node_idx: idx,
                    },
                );
                idents.push(orig_graph.idents[orig_idx]);
                is_self_async.push(orig_graph.is_self_async[orig_idx]);
                if let (Some(col), Some(orig_col)) = (&mut ident_strings, &orig_graph.ident_strings)
                {
                    col.push(orig_col[orig_idx]);
                }
                if let (Some(col), Some(orig_col)) = (&mut side_effects, &orig_graph.side_effects) {
                    col.push(orig_col[orig_idx]);
                }
                if let (Some(col), Some(orig_col)) = (&mut is_mergeable, &orig_graph.is_mergeable) {
                    col.push(orig_col[orig_idx]);
                }
            }
        }

        let number_of_modules = idents.len();

        type RewrittenEdge = (
            ResolvedVc<Box<dyn Module>>,
            ResolvedVc<Box<dyn Module>>,
            RefData,
            bool, /* is_unused */
        );
        type ForwardEdge = (ResolvedVc<Box<dyn Module>>, RefData, bool);

        // Phase 2: Collect all rewritten outgoing edges in forward order so inserting them yields
        // the exact reverse edge order `SingleModuleGraph` expects.
        let mut pending_edges: Vec<RewrittenEdge> =
            Vec::with_capacity(orig_graph.graph.edge_count());

        for orig_idx in 0..orig_graph.number_of_modules {
            let orig_node_idx = NodeIndex::new(orig_idx);
            let SingleModuleGraphNode::Module(module) = orig_graph.graph[orig_node_idx] else {
                unreachable!();
            };

            // Collect original outgoing edges in forward order (reverse of petgraph's LIFO order).
            let mut forward_edges: Vec<ForwardEdge> = orig_graph
                .graph
                .edges_directed(orig_node_idx, Direction::Outgoing)
                .map(|e| {
                    let edge_key = GraphEdgeIndex {
                        graph_idx: graph_idx as u32,
                        edge_idx: e.id(),
                    };
                    let is_unused = orig_unused_edges.is_some_and(|u| u.contains(&edge_key));
                    let target = orig_graph.graph[e.target()].module();
                    (target, e.weight().clone(), is_unused)
                })
                .collect();
            forward_edges.reverse();

            if let Some(record) = splits.get(&module) {
                // Collect each part's external edges in original source order in a single O(E_out)
                // pass over `forward_edges`, then emit cross-part edges FIRST per part (matching
                // `part_references` order in codegen).
                type PartExtEdge = (ResolvedVc<Box<dyn Module>>, RefData);
                let mut part_ext_edges: Vec<Vec<PartExtEdge>> =
                    vec![Vec::new(); record.parts.len()];
                for (orig_target, ref_data, is_unused) in &forward_edges {
                    if *is_unused {
                        continue;
                    }
                    let Some(part_indices) = record.ref_to_parts.get(&ref_data.reference) else {
                        continue;
                    };
                    if let Some(new_target) =
                        resolve_edge_target(*orig_target, &ref_data.binding_usage.export, splits)
                    {
                        for &p_idx in part_indices {
                            part_ext_edges[p_idx].push((new_target, ref_data.clone()));
                        }
                    }
                }
                for (part_out, ext_edges) in record.parts.iter().zip(part_ext_edges) {
                    for (ref_data, provider) in &part_out.part_edges {
                        pending_edges.push((part_out.module, *provider, ref_data.clone(), false));
                    }
                    for (new_target, ref_data) in ext_edges {
                        pending_edges.push((part_out.module, new_target, ref_data, false));
                    }
                }
                if let Some(all_out) = &record.all_part {
                    for (ref_data, provider) in &all_out.part_edges {
                        pending_edges.push((all_out.module, *provider, ref_data.clone(), false));
                    }
                }
            } else {
                for (orig_target, ref_data, is_unused) in forward_edges {
                    if is_unused {
                        // Preserve unused edges to unsplit targets (drop if target was split,
                        // since unused edges are skipped anyway).
                        if !splits.contains_key(&orig_target) {
                            pending_edges.push((module, orig_target, ref_data, true));
                        }
                    } else if let Some(new_target) =
                        resolve_edge_target(orig_target, &ref_data.binding_usage.export, splits)
                    {
                        pending_edges.push((module, new_target, ref_data, false));
                    }
                }
            }
        }

        // Phase 3: Add any `VisitedModule` nodes referenced by `pending_edges` or `orig_graph`'s
        // entries that belong to an earlier graph layer, then insert all edges in forward order.
        for target in pending_edges
            .iter()
            .map(|&(_, target, _, _)| target)
            .chain(orig_graph.entries.all_modules())
        {
            if let std::collections::hash_map::Entry::Vacant(e) = modules.entry(target)
                && let Some(&target_graph_idx) = new_node_idx.get(&target)
            {
                let node_idx = new_di.add_node(SingleModuleGraphNode::VisitedModule {
                    idx: target_graph_idx,
                    module: target,
                });
                e.insert(node_idx);
            }
        }

        for (src, dst, ref_data, is_unused) in pending_edges {
            let src_idx = modules
                .get(&src)
                .copied()
                .context("missing source module in rewritten split graph")?;
            let dst_idx = modules
                .get(&dst)
                .copied()
                .context("missing target module in rewritten split graph")?;
            let edge_idx = new_di.add_edge(src_idx, dst_idx, ref_data);
            if is_unused {
                new_unused_edges.insert(GraphEdgeIndex {
                    graph_idx: graph_idx as u32,
                    edge_idx,
                });
            }
        }

        new_di.shrink_to_fit();

        let single = SingleModuleGraph {
            graph: TracedDiGraph(new_di),
            number_of_modules,
            idents,
            is_self_async,
            ident_strings,
            side_effects,
            is_mergeable,
            modules,
            entries: orig_graph.entries.clone(),
            force_activated: orig_graph.force_activated,
            entry_nodes: OnceLock::new(),
        }
        .resolved_cell();
        rewritten_graphs.push(Some(single));
    }

    // Build updated `BindingUsageInfo` with used_exports for all new parts + split_redirects.
    let mut used_exports = binding_usage.used_exports.owned().await?;
    let mut split_redirects = match binding_usage.split_redirects {
        Some(existing) => existing.owned().await?,
        None => FxHashMap::default(),
    };

    let mut partial_ns_updated: Option<FxHashSet<ResolvedVc<Box<dyn Module>>>> = None;
    for (&orig_module, record) in splits {
        for part_out in &record.parts {
            let usage = if part_out.used_exports.is_empty() {
                ModuleExportUsageInfo::Evaluation
            } else {
                ModuleExportUsageInfo::Exports(part_out.used_exports.clone())
            };
            used_exports.insert(part_out.module, usage);
        }
        if let Some(all_out) = &record.all_part {
            used_exports.insert(all_out.module, ModuleExportUsageInfo::All);
        }
        if orig_partial_ns_modules.contains(&orig_module) {
            let set = partial_ns_updated.get_or_insert_with(|| orig_partial_ns_modules.clone());
            for part_out in record.parts.iter().chain(record.all_part.iter()) {
                set.insert(part_out.module);
            }
        }
        split_redirects.insert(
            orig_module,
            SplitModuleRedirect {
                init_part: record.init_part,
                all_part: record.all_part.as_ref().map(|p| p.module),
                export_parts: record.export_parts.clone(),
            },
        );
    }

    let partial_namespace_modules = match partial_ns_updated {
        Some(updated) => ResolvedVc::cell(updated),
        None => binding_usage.partial_namespace_modules,
    };

    let new_binding_usage = BindingUsageInfo {
        unused_references: binding_usage.unused_references,
        unused_references_edges: ResolvedVc::cell(new_unused_edges),
        used_exports: ResolvedVc::cell(used_exports),
        export_circuit_breakers: binding_usage.export_circuit_breakers,
        partial_namespace_modules,
        split_redirects: Some(ResolvedVc::cell(split_redirects)),
    }
    .cell_from_split()
    .to_resolved()
    .await?;

    Ok((rewritten_graphs, new_binding_usage))
}
