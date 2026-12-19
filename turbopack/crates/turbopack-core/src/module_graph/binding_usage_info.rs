use std::{cmp::Reverse, collections::hash_map::Entry};

use anyhow::{Context, Result, bail};
use auto_hash_map::AutoSet;
use bincode::{Decode, Encode};
use rustc_hash::{FxHashMap, FxHashSet};
use tracing::Instrument;
use turbo_frozenmap::FrozenMap;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    JoinIterExt, NonLocalValue, OperationVc, ReadRef, ResolvedVc, TryJoinIterExt, Vc,
};

use crate::{
    chunk::chunking_context::UnusedReferences,
    module::{ExportBinding, ExportBindings, Module},
    module_graph::{
        GraphEdgeIndex, GraphTraversalAction, ModuleGraph,
        side_effect_module_info::compute_side_effect_free_module_info,
    },
    reference::ModuleReference,
    resolve::{ExportUsage, ImportUsage},
};

/// Diagnostics only: set `TURBOPACK_PRINT_CYCLE_STATS=1` to print per-build cycle statistics.
/// Available in release builds so it can be measured on real applications.
static PRINT_CYCLE_STATS: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| {
    std::env::var_os("TURBOPACK_PRINT_CYCLE_STATS").is_some_and(|v| v == "1" || v == "true")
});

#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct UsedExportsMap(FxHashMap<ResolvedVc<Box<dyn Module>>, ModuleExportUsageInfo>);

#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct ExportCircuitBreakers(FxHashSet<ResolvedVc<Box<dyn Module>>>);

/// Modules that are read through a *partial namespace object* — an
/// [`ExportUsage::PartialNamespaceObject`] edge points at them.
///
/// The used export names are still known individually (that is why the usage stays
/// [`ModuleExportUsageInfo::Exports`]), but the reads went through a namespace value: a namespace
/// binding's member reads or destructuring, or the object a dynamic `import()` resolves to. Some of
/// those reads are lowered to direct named accesses and some are not, and this set does not
/// distinguish them — so a consumer that wants to rename the module's export keys has to assume the
/// original names may still be read somewhere, and leave them alone.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct PartialNamespaceModules(FxHashSet<ResolvedVc<Box<dyn Module>>>);

/// The module graph edges of references that are unused and should be skipped during traversals.
#[turbo_tasks::value(transparent, cell = "keyed")]
#[derive(Debug)]
pub struct UnusedReferenceEdges(FxHashSet<GraphEdgeIndex>);

/// A used export whose value can be read once into a local, instead of through the exporting
/// module's namespace at every use.
#[derive(Clone, Hash, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub struct CapturableExport {
    /// The module that declares the binding, after following re-exports.
    pub origin_module: ResolvedVc<Box<dyn Module>>,
    /// The name `origin_module` exports the binding under.
    pub origin_export: RcStr,
    /// Whether calling the value could observe the receiver it is called with.
    pub maybe_uses_this: bool,
}

/// The [`CapturableExport`]s of one module, by the name that module exports them under.
#[turbo_tasks::value(transparent)]
pub struct CapturableExports(FrozenMap<RcStr, CapturableExport>);

#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct CapturableExportsMap(
    FxHashMap<ResolvedVc<Box<dyn Module>>, FrozenMap<RcStr, CapturableExport>>,
);

#[turbo_tasks::value]
#[derive(Clone, Default, Debug)]
pub struct BindingUsageInfo {
    unused_references: ResolvedVc<UnusedReferences>,
    unused_references_edges: ResolvedVc<UnusedReferenceEdges>,

    used_exports: ResolvedVc<UsedExportsMap>,
    export_circuit_breakers: ResolvedVc<ExportCircuitBreakers>,
    partial_namespace_modules: ResolvedVc<PartialNamespaceModules>,
    capturable_exports: ResolvedVc<CapturableExportsMap>,
}

/// Where each used reference leads. `None` when a reference leads to more than one module.
type ReferenceTargets =
    FxHashMap<ResolvedVc<Box<dyn ModuleReference>>, Option<ResolvedVc<Box<dyn Module>>>>;

/// What following an export through its re-exports found.
#[derive(Clone)]
enum Resolution {
    /// The module does not export the name at all.
    NotExported,
    /// The export ends at something that cannot be captured: a binding that can be reassigned, a
    /// namespace, a module that doesn't describe its exports, or a cycle of re-exports.
    Opaque,
    Capturable(CapturableExport),
}

/// Follows exports through re-exports to the binding that declares them, across the whole graph.
///
/// This runs inside [`compute_binding_usage_info`] as plain code rather than as turbo tasks, so a
/// cycle of re-exports is caught here rather than becoming a cycle between tasks.
struct ExportResolver<'a> {
    export_bindings: &'a FxHashMap<ResolvedVc<Box<dyn Module>>, ReadRef<ExportBindings>>,
    reference_targets: &'a ReferenceTargets,
    resolved: FxHashMap<(ResolvedVc<Box<dyn Module>>, RcStr), Resolution>,
}

impl ExportResolver<'_> {
    fn resolve(&mut self, module: ResolvedVc<Box<dyn Module>>, name: &RcStr) -> Resolution {
        let key = (module, name.clone());
        if let Some(resolution) = self.resolved.get(&key) {
            return resolution.clone();
        }
        // Seen again before this lookup finishes means a cycle of re-exports, which is opaque.
        self.resolved.insert(key.clone(), Resolution::Opaque);
        let resolution = self.resolve_uncached(module, name);
        self.resolved.insert(key, resolution.clone());
        resolution
    }

    fn resolve_uncached(
        &mut self,
        module: ResolvedVc<Box<dyn Module>>,
        name: &RcStr,
    ) -> Resolution {
        let Some(bindings) = self.export_bindings.get(&module) else {
            return Resolution::Opaque;
        };
        if !bindings.describes_exports {
            // The module might export the name, even through an `export *` that would otherwise
            // fall through to a later one.
            return Resolution::Opaque;
        }
        match bindings.exports.get(name) {
            Some(ExportBinding::Local {
                is_constant: true,
                maybe_uses_this,
            }) => Resolution::Capturable(CapturableExport {
                origin_module: module,
                origin_export: name.clone(),
                maybe_uses_this: *maybe_uses_this,
            }),
            Some(ExportBinding::Local { .. } | ExportBinding::Opaque) => Resolution::Opaque,
            Some(ExportBinding::Reexport {
                reference,
                name: forwarded,
            }) => match self.target(*reference) {
                Some(target) => self.resolve(target, forwarded),
                None => Resolution::Opaque,
            },
            // `export *` never forwards `default`.
            None if name == "default" => Resolution::NotExported,
            None => {
                // The first `export *` that exports the name wins.
                for star_reference in &bindings.star_reexports {
                    let Some(target) = self.target(*star_reference) else {
                        // It might have been the one to export the name.
                        return Resolution::Opaque;
                    };
                    match self.resolve(target, name) {
                        Resolution::NotExported => continue,
                        resolution => return resolution,
                    }
                }
                Resolution::NotExported
            }
        }
    }

    /// Every name `module` exports, including through `export *`.
    fn exported_names(&self, module: ResolvedVc<Box<dyn Module>>) -> FxHashSet<RcStr> {
        let mut names = FxHashSet::default();
        let mut visited = FxHashSet::default();
        let mut queue = vec![(module, true)];
        while let Some((module, include_default)) = queue.pop() {
            if !visited.insert(module) {
                continue;
            }
            let Some(bindings) = self.export_bindings.get(&module) else {
                continue;
            };
            names.extend(
                bindings
                    .exports
                    .keys()
                    .filter(|name| include_default || *name != "default")
                    .cloned(),
            );
            queue.extend(
                bindings
                    .star_reexports
                    .iter()
                    .filter_map(|reference| self.target(*reference))
                    .map(|target| (target, false)),
            );
        }
        names
    }

    fn target(
        &self,
        reference: ResolvedVc<Box<dyn ModuleReference>>,
    ) -> Option<ResolvedVc<Box<dyn Module>>> {
        self.reference_targets.get(&reference).copied().flatten()
    }
}

#[turbo_tasks::value(transparent)]
pub struct OptionBindingUsageInfo(Option<ResolvedVc<BindingUsageInfo>>);

#[turbo_tasks::value]
pub struct ModuleExportUsage {
    pub export_usage: ResolvedVc<ModuleExportUsageInfo>,
    /// Whether this module must expose exports before imports. This is conservative when export
    /// usage analysis did not run, because a cycle cannot be ruled out.
    pub is_circuit_breaker: bool,
    /// Whether this module is read through a namespace value somewhere, which means one of those
    /// reads may still use an original export name. See [`PartialNamespaceModules`].
    pub namespace_object_may_escape: bool,
    /// The used exports of this module whose value can be captured, found by following re-exports
    /// to the binding each one forwards. Empty when export usage analysis did not run.
    pub capturable_exports: ResolvedVc<CapturableExports>,
}
#[turbo_tasks::value_impl]
impl ModuleExportUsage {
    #[turbo_tasks::function]
    pub async fn unknown() -> Result<Vc<Self>> {
        Ok(Self {
            export_usage: ModuleExportUsageInfo::all().to_resolved().await?,
            is_circuit_breaker: true,
            namespace_object_may_escape: true,
            capturable_exports: ResolvedVc::cell(FrozenMap::default()),
        }
        .cell())
    }
}

impl BindingUsageInfo {
    pub async fn used_exports(
        &self,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<ModuleExportUsage>> {
        let is_circuit_breaker = self.export_circuit_breakers.contains_key(&module).await?;
        let Some(exports) = self.used_exports.get(&module).await? else {
            bail!(
                "export usage not found for module: {:?}",
                module.ident_string().await?
            );
        };
        let namespace_object_may_escape =
            self.partial_namespace_modules.contains_key(&module).await?;
        let capturable_exports = self
            .capturable_exports
            .get(&module)
            .await?
            .map(|exports| (*exports).clone())
            .unwrap_or_default();
        Ok(ModuleExportUsage {
            export_usage: (*exports).clone().resolved_cell(),
            is_circuit_breaker,
            namespace_object_may_escape,
            capturable_exports: ResolvedVc::cell(capturable_exports),
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl BindingUsageInfo {
    #[turbo_tasks::function]
    pub fn unused_references(&self) -> Vc<UnusedReferences> {
        *self.unused_references
    }

    #[turbo_tasks::function]
    pub fn unused_references_edges(&self) -> Vc<UnusedReferenceEdges> {
        *self.unused_references_edges
    }
}

/// Computes which exports and references of the modules in `graph` are used.
///
/// With `drop_unused_module_data`, modules that are not reachable via used references (i.e. that
/// remove_unused_imports removes) are hinted to drop data they only retain for code generation, see
/// [`Module::drop_code_gen_data_hint`]. Only enable this when this graph decides which modules
/// are code generated, otherwise the data might be needed again and has to be recomputed.
#[turbo_tasks::function(operation)]
pub async fn compute_binding_usage_info(
    graph: OperationVc<ModuleGraph>,
    remove_unused_imports: bool,
    drop_unused_module_data: bool,
) -> Result<Vc<BindingUsageInfo>> {
    let span_outer = tracing::info_span!(
        "compute binding usage info",
        visit_count = tracing::field::Empty,
        unused_reference_count = tracing::field::Empty
    );
    let span = span_outer.clone();

    async move {
        let mut used_exports = FxHashMap::<_, ModuleExportUsageInfo>::default();
        let mut partial_namespace_modules = FxHashSet::default();
        #[cfg(debug_assertions)]
        let mut debug_unused_references_name = FxHashSet::<(
            ResolvedVc<Box<dyn Module>>,
            ExportUsage,
            bool,
            ResolvedVc<Box<dyn Module>>,
        )>::default();
        let mut unused_references_edges = FxHashSet::default();
        let mut unused_references =
            FxHashMap::<_, FxHashSet<ResolvedVc<Box<dyn Module>>>>::default();
        // Recorded as the traversal goes, so re-exports can be followed below.
        let mut reference_targets = ReferenceTargets::default();

        let graph = graph.connect();
        let graph_ref = graph.await?;
        if graph_ref.unused_references_edges.is_some() {
            // Reject graphs that already have binding usage info. Recomputing it on such a graph
            // is unfortunately easy to do with
            // ```
            // fn get_module_graph(){
            //   let graph = ....;
            //   let graph = graph.without_unused_references(compute_binding_usage_info(graph));
            //   return graph
            // }
            //
            // compute_binding_usage_info(get_module_graph())
            // ```
            panic!(
                "don't run compute_binding_usage_info on a graph after calling \
                 without_unused_references"
            );
        }
        let side_effect_free_modules = if remove_unused_imports {
            let side_effect_free_modules = compute_side_effect_free_module_info(graph).await?;
            span.record("side_effect_free_modules", side_effect_free_modules.len());
            Some(side_effect_free_modules)
        } else {
            None
        };

        // Visit modules in reverse postorder. In an acyclic graph, this processes each module only
        // after all modules importing it, i.e. once, with its final usage. Cycles still rely on the
        // fixed point and may revisit modules in or after them. This avoids order-dependent
        // revisits in DAG-shaped graphs, at the cost of an additional traversal to compute ranks
        // (shared with the other analyses of this graph).
        let module_rank = graph_ref.entry_ranks()?;

        let visit_count = graph_ref.traverse_edges_fixed_point_with_priority(
            graph_ref
                .all_chunk_group_entry_modules()
                .map(|m| {
                    Ok((
                        m,
                        Reverse(*module_rank.get(&m).context("Module rank not found")?),
                    ))
                })
                .collect::<Result<Vec<_>>>()?,
            &mut (),
            |parent, target, _, _| {
                // Entries are always used
                let Some((parent, ref_data, edge)) = parent else {
                    used_exports.insert(target, ModuleExportUsageInfo::All);
                    return Ok(GraphTraversalAction::Continue);
                };

                if remove_unused_imports {
                    // If this is an evaluation reference and the target has no side effects
                    // then we can drop it. NOTE: many `imports` create parallel Evaluation
                    // and Named/All references. Required edges are kept, see
                    // `BindingUsage::required`.
                    if matches!(&ref_data.binding_usage.export, ExportUsage::Evaluation)
                        && !ref_data.binding_usage.required
                        && side_effect_free_modules
                            .as_ref()
                            .expect("this must be present if `remove_unused_imports` is true")
                            .contains(&target)
                    {
                        #[cfg(debug_assertions)]
                        debug_unused_references_name.insert((
                            parent,
                            ref_data.binding_usage.export.clone(),
                            ref_data.binding_usage.required,
                            target,
                        ));
                        unused_references_edges.insert(edge);
                        unused_references
                            .entry(ref_data.reference)
                            .or_default()
                            .insert(target);
                        return Ok(GraphTraversalAction::Skip);
                    }
                    // If the current edge is an unused import, skip it
                    match &ref_data.binding_usage.import {
                        ImportUsage::Exports(exports) => {
                            let source_used_exports = used_exports
                                .get(&parent)
                                .context("parent module must have usage info")?;
                            if exports
                                .iter()
                                .all(|e| !source_used_exports.is_export_used(e))
                            {
                                // all exports are unused
                                #[cfg(debug_assertions)]
                                debug_unused_references_name.insert((
                                    parent,
                                    ref_data.binding_usage.export.clone(),
                                    ref_data.binding_usage.required,
                                    target,
                                ));
                                unused_references_edges.insert(edge);
                                unused_references
                                    .entry(ref_data.reference)
                                    .or_default()
                                    .insert(target);

                                return Ok(GraphTraversalAction::Skip);
                            } else {
                                #[cfg(debug_assertions)]
                                debug_unused_references_name.remove(&(
                                    parent,
                                    ref_data.binding_usage.export.clone(),
                                    ref_data.binding_usage.required,
                                    target,
                                ));
                                unused_references_edges.remove(&edge);
                                if let Entry::Occupied(mut e) =
                                    unused_references.entry(ref_data.reference)
                                {
                                    e.get_mut().remove(&target);
                                    if e.get().is_empty() {
                                        e.remove();
                                    }
                                }
                                // Continue, add export
                            }
                        }
                        ImportUsage::TopLevel => {
                            #[cfg(debug_assertions)]
                            debug_unused_references_name.remove(&(
                                parent,
                                ref_data.binding_usage.export.clone(),
                                ref_data.binding_usage.required,
                                target,
                            ));
                            unused_references_edges.remove(&edge);
                            if let Entry::Occupied(mut e) =
                                unused_references.entry(ref_data.reference)
                            {
                                e.get_mut().remove(&target);
                                if e.get().is_empty() {
                                    e.remove();
                                }
                            }
                            // Continue, has to always be included
                        }
                    }
                }

                match reference_targets.entry(ref_data.reference) {
                    Entry::Vacant(entry) => {
                        entry.insert(Some(target));
                    }
                    Entry::Occupied(mut entry) => {
                        if *entry.get() != Some(target) {
                            entry.insert(None);
                        }
                    }
                }

                let is_first_visit = !used_exports.contains_key(&target);
                let changed = match &ref_data.binding_usage.export {
                    ExportUsage::Passthrough {
                        namespace_object_may_escape,
                    } => {
                        // Passthrough edges always carry namespace provenance that already reached
                        // their parent. Some edges (for example a forwarded CommonJS namespace)
                        // additionally expose the target's original property names themselves.
                        let namespace_changed = if *namespace_object_may_escape
                            || partial_namespace_modules.contains(&parent)
                        {
                            partial_namespace_modules.insert(target)
                        } else {
                            false
                        };
                        let usage_changed = if parent == target {
                            // Merging the usage of a module into itself never changes it (and
                            // `get_disjoint_mut` would panic on the duplicate key).
                            false
                        } else {
                            used_exports.entry(target).or_default();
                            let [Some(parent_usage), Some(target_usage)] =
                                used_exports.get_disjoint_mut([&parent, &target])
                            else {
                                bail!("parent module must have usage info");
                            };
                            target_usage.add_usage_info(parent_usage)
                        };
                        namespace_changed || usage_changed
                    }
                    export_usage => {
                        // A partial namespace edge means `target` is read through a namespace
                        // value. We know which names are used, but not that every read was
                        // lowered to a direct named access.
                        //
                        // The provenance can be new even when the used names are not (the target
                        // already uses `All` or these names), and it still has to be forwarded
                        // over the target's passthrough edges, so it counts as a change.
                        let namespace_changed =
                            matches!(export_usage, ExportUsage::PartialNamespaceObject(_))
                                && partial_namespace_modules.insert(target);
                        let usage_changed =
                            used_exports.entry(target).or_default().add(export_usage);
                        namespace_changed || usage_changed
                    }
                };
                if changed || is_first_visit {
                    // First visit, or the used exports/namespace provenance changed. Either can
                    // cause more imports to become used downstream.
                    Ok(GraphTraversalAction::Continue)
                } else {
                    Ok(GraphTraversalAction::Skip)
                }
            },
            |successor, _| {
                Ok(Reverse(
                    *module_rank
                        .get(&successor)
                        .context("Module rank not found")?,
                ))
            },
        )?;

        // Compute cycles and select modules to be 'circuit breakers'
        //
        // To break cycles we need to ensure that no importing module can observe a
        // partially populated exports object.
        //
        // A circuit breaker module will need to eagerly export lazy getters for its exports to
        // break an evaluation cycle all other modules can export values after defining them
        //
        // In particular, this is also needed with scope hoisting and self-imports, as in
        // that case `__turbopack_esm__` is what initializes the exports object. (Without
        // scope hoisting, the exports object is already populated before any executing the
        // module factory.)
        let mut export_circuit_breakers = FxHashSet::default();

        // Diagnostics only, enabled with `TURBOPACK_PRINT_CYCLE_STATS=1`. Measures how much each
        // of the two `partially_observable` clauses contributes, to judge whether pruning the
        // entry set with real chunk-group reachability would pay for itself.
        let mut cycle_stats: Vec<(usize, usize, usize, usize)> = Vec::new();
        // The members of each cycle, so the biggest ones can be printed by name.
        #[allow(clippy::type_complexity)]
        let mut cycle_members: Vec<(
            Vec<ResolvedVc<Box<dyn Module>>>,
            FxHashSet<ResolvedVc<Box<dyn Module>>>,
            FxHashSet<ResolvedVc<Box<dyn Module>>>,
        )> = Vec::new();

        graph_ref.traverse_cycles(
            // No need to traverse edges that are unused.
            |e| e.chunking_type.is_parallel() && !unused_references.contains_key(&e.reference),
            |cycle| {
                // Only the modules that can be read before they finish evaluating need to break
                // the cycle. The rest are fully evaluated by the time anything reads them, so they
                // can keep exporting values instead of getters.
                export_circuit_breakers.extend(cycle.partially_observable.iter().map(|n| **n));
                if *PRINT_CYCLE_STATS {
                    // Modules that only the back-edge clause caught, i.e. what would survive even
                    // if the entry set were pruned to nothing.
                    let entry_set = cycle.entry_observable.iter().collect::<FxHashSet<_>>();
                    let back_edge_only = cycle
                        .back_edge_observable
                        .iter()
                        .filter(|m| !entry_set.contains(*m))
                        .count();
                    cycle_stats.push((
                        cycle.modules.len(),
                        cycle.partially_observable.len(),
                        cycle.entry_observable.len(),
                        back_edge_only,
                    ));
                    cycle_members.push((
                        cycle.modules.iter().map(|m| **m).collect(),
                        cycle.back_edge_observable.iter().map(|m| **m).collect(),
                        cycle.entry_observable.iter().map(|m| **m).collect(),
                    ));
                }
                Ok(())
            },
        )?;

        if *PRINT_CYCLE_STATS && !cycle_stats.is_empty() {
            use turbo_tasks::TryJoinIterExt;
            let multi = cycle_stats.iter().filter(|s| s.0 > 1).count();
            let multi_entry = cycle_stats.iter().filter(|s| s.0 > 1 && s.2 > 1).count();
            let largest = cycle_stats.iter().map(|s| s.0).max().unwrap_or(0);
            let total_modules: usize = cycle_stats.iter().map(|s| s.0).sum();
            let total_observable: usize = cycle_stats.iter().map(|s| s.1).sum();
            let total_entry: usize = cycle_stats.iter().map(|s| s.2).sum();
            let total_back_edge_only: usize = cycle_stats.iter().map(|s| s.3).sum();
            println!(
                "CYCLE_STATS cycles={} multi_member={} multi_entry={} largest={}                  cycle_modules={} observable={} entry_clause={} back_edge_only={}",
                cycle_stats.len(),
                multi,
                multi_entry,
                largest,
                total_modules,
                total_observable,
                total_entry,
                total_back_edge_only,
            );
            // Per-cycle detail for the biggest cycles, where pruning would matter most.
            let mut by_size = cycle_stats.clone();
            by_size.sort_by_key(|s| std::cmp::Reverse(s.0));
            for (size, observable, entry, back_edge_only) in by_size.iter().take(15) {
                if *size > 1 {
                    println!(
                        "CYCLE_DETAIL size={size} observable={observable} entry={entry}                          back_edge_only={back_edge_only}"
                    );
                }
            }

            // Name every member of the largest cycles, to inspect what they actually consist of.
            let dump_count: usize = std::env::var("TURBOPACK_DUMP_CYCLES")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(1);
            let mut order: Vec<usize> = (0..cycle_stats.len()).collect();
            order.sort_by_key(|&i| std::cmp::Reverse(cycle_stats[i].0));
            for (rank, &i) in order.iter().take(dump_count).enumerate() {
                let (members, back_edge_set, entry_set) = &cycle_members[i];
                if members.len() < 2 {
                    continue;
                }
                println!(
                    "CYCLE_DUMP_BEGIN rank={rank} size={} observable={} entry={} back_edge_only={}",
                    cycle_stats[i].0, cycle_stats[i].1, cycle_stats[i].2, cycle_stats[i].3
                );
                let named = members
                    .iter()
                    .map(async |m| {
                        let name = m.ident_string().await?;
                        let is_back = back_edge_set.contains(m);
                        let is_entry = entry_set.contains(m);
                        Ok((name.to_string(), is_back, is_entry))
                    })
                    .try_join()
                    .await?;
                let mut named = named;
                named.sort();
                for (name, is_back, is_entry) in named {
                    let tag = match (is_back, is_entry) {
                        (true, true) => "BACK+ENTRY",
                        (true, false) => "BACK      ",
                        (false, true) => "ENTRY     ",
                        (false, false) => "-         ",
                    };
                    println!("CYCLE_MEMBER {tag} {name}");
                }
                println!("CYCLE_DUMP_END rank={rank}");
            }
        }

        span.record("visit_count", visit_count);
        span.record("unused_reference_count", unused_references.len());

        if drop_unused_module_data {
            // The traversal visits every module that is reachable via used references (and sets
            // its usage), so the remaining ones are unused.
            graph_ref
                .iter_nodes()
                .filter(|module| !used_exports.contains_key(module))
                .map(async |module| {
                    module
                        .into_trait_ref()
                        .await?
                        .drop_code_gen_data_hint()
                        .await
                })
                .try_join()
                .await?;
        }

        let export_bindings = used_exports
            .iter()
            .filter(|(_, usage)| !matches!(usage, ModuleExportUsageInfo::Evaluation))
            .map(async |(module, _)| Ok((*module, module.export_bindings().await?)))
            .join()
            .await
            .into_iter()
            .collect::<Result<FxHashMap<_, _>>>()?;
        let capturable_exports = {
            let mut resolver = ExportResolver {
                export_bindings: &export_bindings,
                reference_targets: &reference_targets,
                resolved: FxHashMap::default(),
            };
            used_exports
                .iter()
                .filter_map(|(module, usage)| {
                    let names = match usage {
                        ModuleExportUsageInfo::Evaluation => return None,
                        ModuleExportUsageInfo::Exports(names) => names.iter().cloned().collect(),
                        ModuleExportUsageInfo::All => resolver.exported_names(*module),
                    };
                    let capturable = names
                        .into_iter()
                        .filter_map(|name| {
                            let Resolution::Capturable(export) = resolver.resolve(*module, &name)
                            else {
                                return None;
                            };
                            Some((name, export))
                        })
                        .collect::<Vec<_>>();
                    (!capturable.is_empty()).then(|| (*module, FrozenMap::from(capturable)))
                })
                .collect::<FxHashMap<_, _>>()
        };

        #[cfg(debug_assertions)]
        {
            use std::sync::LazyLock;
            static PRINT_UNUSED_REFERENCES: LazyLock<bool> = LazyLock::new(|| {
                std::env::var_os("TURBOPACK_PRINT_UNUSED_REFERENCES")
                    .is_some_and(|v| v == "1" || v == "true")
            });
            if *PRINT_UNUSED_REFERENCES {
                use turbo_tasks::TryJoinIterExt;
                println!(
                    "unused references: {:#?}",
                    debug_unused_references_name
                        .iter()
                        .map(async |(s, e, required, t)| Ok((
                            s.ident_string().await?,
                            e,
                            required,
                            t.ident_string().await?,
                        )))
                        .try_join()
                        .await?
                );
            }

            static PRINT_USED_EXPORTS: LazyLock<bool> = LazyLock::new(|| {
                std::env::var_os("TURBOPACK_PRINT_USED_EXPORTS")
                    .is_some_and(|v| v == "1" || v == "true")
            });
            if *PRINT_USED_EXPORTS {
                use turbo_tasks::TryJoinIterExt;
                println!(
                    "used exports: {:#?}",
                    used_exports
                        .iter()
                        .map(async |(m, v)| Ok((m.ident_string().await?, v,)))
                        .try_join()
                        .await?
                );
            }
        }

        Ok(BindingUsageInfo {
            unused_references: ResolvedVc::cell(unused_references),
            unused_references_edges: ResolvedVc::cell(unused_references_edges),
            used_exports: ResolvedVc::cell(used_exports),
            export_circuit_breakers: ResolvedVc::cell(export_circuit_breakers),
            partial_namespace_modules: ResolvedVc::cell(partial_namespace_modules),
            capturable_exports: ResolvedVc::cell(capturable_exports),
        }
        .cell())
    }
    .instrument(span_outer)
    .await
}

#[turbo_tasks::value]
#[derive(Default, Clone, Debug)]
pub enum ModuleExportUsageInfo {
    /// Evaluation is needed, but no exports are used.
    #[default]
    Evaluation,
    Exports(AutoSet<RcStr>),
    All,
}

#[turbo_tasks::value_impl]
impl ModuleExportUsageInfo {
    #[turbo_tasks::function]
    pub fn all() -> Vc<Self> {
        ModuleExportUsageInfo::All.cell()
    }
}

impl ModuleExportUsageInfo {
    /// Merge the given usage into self. Returns true if Self changed.
    pub fn add(&mut self, usage: &ExportUsage) -> bool {
        match (&mut *self, usage) {
            (Self::All, _) => false,
            (_, ExportUsage::All) => {
                *self = Self::All;
                true
            }
            (Self::Evaluation, ExportUsage::Named(name)) => {
                // Promote evaluation to something more specific
                *self = Self::Exports(AutoSet::from_iter([name.clone()]));
                true
            }
            (Self::Evaluation, ExportUsage::PartialNamespaceObject(names)) => {
                *self = Self::Exports(AutoSet::from_iter(names.iter().cloned()));
                true
            }
            (Self::Exports(l), ExportUsage::Named(r)) => {
                // Merge exports
                l.insert(r.clone())
            }
            (Self::Exports(l), ExportUsage::PartialNamespaceObject(names)) => {
                let mut changed = false;
                for name in names {
                    changed |= l.insert(name.clone());
                }
                changed
            }
            (_, ExportUsage::Evaluation) => false,
            (_, ExportUsage::Passthrough { .. }) => {
                // Passthrough is normally resolved before `add`. If it reaches this fallback,
                // preserve correctness by widening rather than panicking during graph analysis.
                *self = Self::All;
                true
            }
        }
    }

    /// Merge another module's resolved export usage into this one. Returns true if self changed.
    fn add_usage_info(&mut self, usage: &Self) -> bool {
        match (&mut *self, usage) {
            (Self::All, _) | (_, Self::Evaluation) => false,
            (_, Self::All) => {
                *self = Self::All;
                true
            }
            (Self::Evaluation, Self::Exports(exports)) => {
                *self = Self::Exports(exports.clone());
                true
            }
            (Self::Exports(left), Self::Exports(right)) => {
                let mut changed = false;
                for export in right {
                    changed |= left.insert(export.clone());
                }
                changed
            }
        }
    }

    pub fn is_export_used(&self, export: &RcStr) -> bool {
        match self {
            Self::All => true,
            Self::Evaluation => false,
            Self::Exports(exports) => exports.contains(export),
        }
    }
}

#[cfg(test)]
mod tests {
    use turbo_rcstr::rcstr;

    use super::ModuleExportUsageInfo;
    use crate::resolve::ExportUsage;

    #[test]
    fn resolved_usage_join_is_monotonic() {
        let mut usage = ModuleExportUsageInfo::Evaluation;
        let first = ModuleExportUsageInfo::Exports([rcstr!("first")].into_iter().collect());
        let second = ModuleExportUsageInfo::Exports([rcstr!("second")].into_iter().collect());

        assert!(!usage.add_usage_info(&ModuleExportUsageInfo::Evaluation));
        assert!(usage.add_usage_info(&first));
        assert!(usage.is_export_used(&rcstr!("first")));
        assert!(!usage.add_usage_info(&first));
        assert!(usage.add_usage_info(&second));
        assert!(usage.is_export_used(&rcstr!("second")));
        assert!(!usage.add_usage_info(&ModuleExportUsageInfo::Evaluation));
        assert!(usage.add_usage_info(&ModuleExportUsageInfo::All));
        assert!(!usage.add_usage_info(&second));
        assert!(matches!(usage, ModuleExportUsageInfo::All));
    }

    #[test]
    fn unresolved_passthrough_falls_back_to_all() {
        let mut usage = ModuleExportUsageInfo::Evaluation;

        assert!(usage.add(&ExportUsage::Passthrough {
            namespace_object_may_escape: false,
        }));
        assert!(matches!(usage, ModuleExportUsageInfo::All));
    }
}

#[cfg(test)]
mod graph_tests {
    use anyhow::Result;
    use rustc_hash::FxHashMap;
    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::{ResolvedVc, TryJoinIterExt, Vc};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{FileSystem, FileSystemPath, VirtualFileSystem};

    use super::compute_binding_usage_info;
    use crate::{
        asset::{Asset, AssetContent},
        ident::AssetIdent,
        module::{Module, ModuleSideEffects},
        module_graph::{
            GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
            chunk_group_info::{ChunkGroupEntry, EntryHeuristics},
        },
        reference::{ModuleReference, ModuleReferences, SingleChunkableModuleReference},
        resolve::ExportUsage,
    };

    /// Module name -> outgoing edges `(target name, export usage of the edge)`, in reference order.
    type Edges = Vec<(RcStr, Vec<(RcStr, ExportUsage)>)>;

    #[turbo_tasks::value(shared)]
    struct UsageTestRepo {
        edges: FxHashMap<RcStr, Vec<(RcStr, ExportUsage)>>,
    }

    #[turbo_tasks::value]
    struct UsageTestModule {
        root: FileSystemPath,
        name: RcStr,
        repo: ResolvedVc<UsageTestRepo>,
    }

    #[turbo_tasks::value_impl]
    impl UsageTestModule {
        /// Interned through a task so that every reference to the same name yields the same module.
        #[turbo_tasks::function]
        fn new(root: FileSystemPath, name: RcStr, repo: ResolvedVc<UsageTestRepo>) -> Vc<Self> {
            Self { root, name, repo }.cell()
        }
    }

    #[turbo_tasks::value_impl]
    impl Asset for UsageTestModule {
        #[turbo_tasks::function]
        fn content(&self) -> Vc<AssetContent> {
            panic!("UsageTestModule::content shouldn't be called")
        }
    }

    #[turbo_tasks::value_impl]
    impl Module for UsageTestModule {
        #[turbo_tasks::function]
        fn ident(&self) -> Result<Vc<AssetIdent>> {
            Ok(AssetIdent::from_path(self.root.join(&self.name)?).into_vc())
        }

        #[turbo_tasks::function]
        fn source(&self) -> Vc<crate::source::OptionSource> {
            Vc::cell(None)
        }

        #[turbo_tasks::function]
        async fn references(&self) -> Result<Vc<ModuleReferences>> {
            let repo = self.repo.await?;
            let references = repo
                .edges
                .get(&self.name)
                .into_iter()
                .flatten()
                .map(async |(target, export)| {
                    let target =
                        UsageTestModule::new(self.root.clone(), target.clone(), *self.repo);
                    Ok(ResolvedVc::upcast::<Box<dyn ModuleReference>>(
                        SingleChunkableModuleReference::new(
                            Vc::upcast(target),
                            rcstr!("test-dep"),
                            export_usage_vc(export),
                        )
                        .to_resolved()
                        .await?,
                    ))
                })
                .try_join()
                .await?;
            Ok(Vc::cell(references))
        }

        #[turbo_tasks::function]
        fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
            ModuleSideEffects::SideEffectful.cell()
        }
    }

    /// `ExportUsage` cells are private to `resolve`, so go through its public constructors.
    fn export_usage_vc(export: &ExportUsage) -> Vc<ExportUsage> {
        match export {
            ExportUsage::All => ExportUsage::all(),
            ExportUsage::Named(name) => ExportUsage::named(name.clone()),
            ExportUsage::PartialNamespaceObject(names) => {
                ExportUsage::partial_namespace_object(names.to_vec())
            }
            ExportUsage::Evaluation => ExportUsage::evaluation(),
            ExportUsage::Passthrough {
                namespace_object_may_escape,
            } => ExportUsage::passthrough(*namespace_object_may_escape),
        }
    }

    /// `(module name, namespace_object_may_escape)` for every module in the graph, sorted by name.
    #[turbo_tasks::value(transparent)]
    struct NamespaceEscapes(Vec<(RcStr, bool)>);

    #[turbo_tasks::function(operation, root)]
    async fn namespace_escapes_operation(
        namespace_path_is_longer: bool,
        plain_usage_is_all: bool,
    ) -> Result<Vc<NamespaceEscapes>> {
        let plain_usage = if plain_usage_is_all {
            ExportUsage::All
        } else {
            ExportUsage::Named(rcstr!("a"))
        };
        let edges = namespace_graph(namespace_path_is_longer, plain_usage);
        let root = VirtualFileSystem::new_with_name(rcstr!("test"))
            .root()
            .owned()
            .await?;
        let names = edges
            .iter()
            .flat_map(|(from, to)| {
                std::iter::once(from.clone()).chain(to.iter().map(|(t, _)| t.clone()))
            })
            .collect::<std::collections::BTreeSet<_>>();
        let repo = UsageTestRepo {
            edges: edges.into_iter().collect(),
        }
        .resolved_cell();
        let module = async |name: &RcStr| -> Result<ResolvedVc<Box<dyn Module>>> {
            Ok(ResolvedVc::upcast(
                UsageTestModule::new(root.clone(), name.clone(), *repo)
                    .to_resolved()
                    .await?,
            ))
        };

        let single_graph = SingleModuleGraph::new_with_entries(
            GraphEntries::resolved_cell(GraphEntries::new(
                vec![ChunkGroupEntry::Entry {
                    modules: vec![module(&rcstr!("entry")).await?],
                    heuristics: EntryHeuristics::default(),
                }],
                vec![],
            )),
            ModuleGraphOptions {
                include_binding_usage: true,
                ..Default::default()
            },
        );
        let graph = ModuleGraph::from_graphs(vec![single_graph], None);
        let binding_usage = compute_binding_usage_info(
            graph, /* remove_unused_imports */ false, /* drop_unused_module_data */ false,
        )
        .connect()
        .await?;

        let escapes = names
            .iter()
            .map(async |name| {
                let usage = binding_usage
                    .used_exports(module(name).await?)
                    .await?
                    .await?;
                Ok((name.clone(), usage.namespace_object_may_escape))
            })
            .try_join()
            .await?;
        Ok(Vc::cell(escapes))
    }

    async fn namespace_escapes(
        namespace_path_is_longer: bool,
        plain_usage_is_all: bool,
    ) -> Vec<(RcStr, bool)> {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let escapes = namespace_escapes_operation(namespace_path_is_longer, plain_usage_is_all)
                .read_strongly_consistent()
                .await?;
            Ok((*escapes).clone())
        })
        .await
        .unwrap()
    }

    fn namespace_a() -> ExportUsage {
        ExportUsage::PartialNamespaceObject([rcstr!("a")].into_iter().collect())
    }

    fn reexport_all() -> ExportUsage {
        // `export * from "y"`
        ExportUsage::Passthrough {
            namespace_object_may_escape: false,
        }
    }

    /// `x` is reached directly from `entry` and through `entry -> m1 -> m2 -> x`; `x -> y` is an
    /// `export *` passthrough edge.
    ///
    /// When `namespace_path_is_longer` is true, the plain edge reaches `x` first and its
    /// passthrough is processed before the namespace edge. In that order, the namespace usage does
    /// not add any export to `x`. Otherwise namespace provenance reaches `x` first.
    fn namespace_graph(namespace_path_is_longer: bool, plain_usage: ExportUsage) -> Edges {
        let (direct_usage, late_usage) = if namespace_path_is_longer {
            (plain_usage, namespace_a())
        } else {
            (namespace_a(), plain_usage)
        };
        vec![
            (
                rcstr!("entry"),
                vec![
                    (rcstr!("x"), direct_usage),
                    (rcstr!("m1"), ExportUsage::All),
                ],
            ),
            (rcstr!("m1"), vec![(rcstr!("m2"), ExportUsage::All)]),
            (rcstr!("m2"), vec![(rcstr!("x"), late_usage)]),
            (rcstr!("x"), vec![(rcstr!("y"), reexport_all())]),
        ]
    }

    fn expected_escapes() -> Vec<(RcStr, bool)> {
        vec![
            (rcstr!("entry"), false),
            (rcstr!("m1"), false),
            (rcstr!("m2"), false),
            (rcstr!("x"), true),
            (rcstr!("y"), true),
        ]
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn late_namespace_usage_of_all_module_reaches_passthrough_target() {
        assert_eq!(namespace_escapes(true, true).await, expected_escapes());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn late_namespace_usage_of_already_used_name_reaches_passthrough_target() {
        assert_eq!(namespace_escapes(true, false).await, expected_escapes());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn early_namespace_usage_of_all_module_reaches_passthrough_target() {
        assert_eq!(namespace_escapes(false, true).await, expected_escapes());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn early_namespace_usage_of_already_used_name_reaches_passthrough_target() {
        assert_eq!(namespace_escapes(false, false).await, expected_escapes());
    }
}
