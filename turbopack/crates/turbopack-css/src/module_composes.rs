//! Flattening of CSS Modules `composes` across a module graph.
//!
//! Each CSS module only knows the classes it composes directly (see [`ModuleCssClasses`]). To
//! export the full list of class names, local and `composes: ... from ...` references have to be
//! followed transitively, which can cross module boundaries and can form cycles. This is done at
//! code generation time, so that the generated code only contains plain class name strings.
//!
//! It is split into three steps, so that a change to the classes of one module only recomputes
//! what depends on them:
//!
//! 1. [`css_modules_composes`] collects the structure of the module graph: the module each
//!    `composes: ... from ...` reference points to, and the cycles of CSS modules that compose from
//!    each other, found with [`ModuleGraphSnapshot::traverse_cycles`]. It doesn't read any classes.
//! 2. `partial_classes` expands the classes of a single module, or of all modules of a cycle
//!    together (`cycle_partial_classes`), so that the result doesn't depend on which of them is
//!    reached first. Classes composed from modules outside of the cycle are kept as references.
//! 3. [`css_module_flattened_classes`] expands these references, using the partial classes of the
//!    modules they point to. Each referenced class is expanded at most once per export, so classes
//!    that are composed through many paths are only expanded once.
//!
//! [`ModuleCssClasses`]: crate::module_asset::ModuleCssClasses
//! [`ModuleGraphSnapshot::traverse_cycles`]: turbopack_core::module_graph::ModuleGraphSnapshot::traverse_cycles

use anyhow::{Result, bail};
use rustc_hash::{FxHashMap, FxHashSet};
use turbo_tasks::{FxIndexSet, OrderedAutoMap, ReadRef, ResolvedVc, TryJoinIterExt, Vc, turbofmt};
use turbopack_core::{
    module::Module,
    module_graph::{GraphTraversalAction, ModuleGraph, RefData},
};

use crate::{
    module_asset::{EcmascriptCssModule, ModuleCssClass},
    references::compose::CssModuleComposeReference,
};

/// The fully expanded class names of every export of a CSS module, in the order they are
/// exported: the export's own class name first, then every composed class name in pre-order,
/// with duplicates removed (keeping the first occurrence).
///
/// This is a `Vec` rather than an `IndexMap` so cell equality also includes export order.
#[turbo_tasks::value]
#[derive(Debug, Clone)]
pub(crate) struct FlattenedCssModuleClasses(pub Vec<(String, Vec<String>)>);

/// How a CSS module composes from other CSS modules in a module graph.
#[turbo_tasks::value]
#[derive(Debug, Clone, Default)]
pub(crate) struct CssModuleComposes {
    /// The CSS module each `composes: ... from ...` reference points to, from the module graph.
    targets: Vec<(
        ResolvedVc<CssModuleComposeReference>,
        ResolvedVc<EcmascriptCssModule>,
    )>,
    /// The first module of the cycle of CSS modules that compose from each other that this module
    /// is part of, which identifies the cycle.
    cycle: Option<ResolvedVc<EcmascriptCssModule>>,
    /// All modules of the cycle, only set on its first module.
    cycle_members: Vec<ResolvedVc<EcmascriptCssModule>>,
}

/// [`CssModuleComposes`] for every CSS module in a module graph.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub(crate) struct CssModulesComposes(FxHashMap<ResolvedVc<EcmascriptCssModule>, CssModuleComposes>);

/// A class name of a partially expanded export, see [`PartialCssModuleClasses`].
#[turbo_tasks::value]
#[derive(Debug, Clone)]
pub(crate) enum PartialCssClass {
    Name(String),
    /// The classes of `export` of `module`, which is not part of the same cycle.
    Composes {
        module: ResolvedVc<EcmascriptCssModule>,
        export: String,
    },
}

/// The exports of a CSS module, with all `composes` within its cycle of CSS modules (or within the
/// module, if it's not part of a cycle) expanded, and references to the classes composed from
/// other modules.
///
/// The entries of an export are in pre-order, without duplicates.
#[turbo_tasks::value]
#[derive(Debug, Clone, Default)]
pub(crate) struct PartialCssModuleClasses(Vec<(String, Vec<PartialCssClass>)>);

/// [`PartialCssModuleClasses`] for every module of a cycle.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub(crate) struct CycleCssModuleClasses(
    FxHashMap<ResolvedVc<EcmascriptCssModule>, PartialCssModuleClasses>,
);

/// Whether a module graph edge is a `composes: ... from ...` reference.
fn is_composes_edge(edge: &RefData) -> bool {
    ResolvedVc::try_downcast_type::<CssModuleComposeReference>(edge.reference).is_some()
}

/// Collects how every CSS module in `module_graph` composes from other CSS modules.
///
/// This only depends on the module graph, not on the classes of the modules.
#[turbo_tasks::function(root)]
pub(crate) async fn css_modules_composes(
    module_graph: ResolvedVc<ModuleGraph>,
) -> Result<Vc<CssModulesComposes>> {
    let graph = module_graph.await?;

    let mut composes: FxHashMap<_, _> = graph
        .iter_reachable_modules()?
        .filter_map(ResolvedVc::try_downcast_type::<EcmascriptCssModule>)
        .map(|module| (module, CssModuleComposes::default()))
        .collect();
    let roots: Vec<ResolvedVc<Box<dyn Module>>> = composes
        .keys()
        .map(|module| ResolvedVc::upcast(*module))
        .collect();

    let mut seen = FxHashSet::default();
    graph.traverse_edges_dfs(
        roots,
        &mut (&mut composes, &mut seen),
        |parent, module, (composes, seen)| {
            let Some(module) = ResolvedVc::try_downcast_type::<EcmascriptCssModule>(module) else {
                return Ok(GraphTraversalAction::Exclude);
            };
            if let Some((parent, edge)) = parent {
                // Only follow `composes: ... from ...` references, which always point to CSS
                // modules.
                let Some(reference) =
                    ResolvedVc::try_downcast_type::<CssModuleComposeReference>(edge.reference)
                else {
                    return Ok(GraphTraversalAction::Exclude);
                };
                if let Some(parent) = ResolvedVc::try_downcast_type::<EcmascriptCssModule>(parent)
                    && let Some(parent) = composes.get_mut(&parent)
                {
                    parent.targets.push((reference, module));
                }
            }
            // Visit every module once, so the edges of every module are visited once.
            Ok(if seen.insert(module) {
                GraphTraversalAction::Continue
            } else {
                GraphTraversalAction::Exclude
            })
        },
        |_, _, _| Ok(()),
        /* include_traced */ false,
        /* include_unused */ false,
    )?;

    for cycle in find_cycles(&graph, &composes)? {
        let first = cycle[0];
        for module in &cycle {
            if let Some(module) = composes.get_mut(module) {
                module.cycle = Some(first);
            }
        }
        if let Some(first) = composes.get_mut(&first) {
            first.cycle_members = cycle;
        }
    }

    Ok(Vc::cell(composes))
}

/// Finds the cycles (strongly connected components) of CSS modules that are connected by
/// `composes: ... from ...` references.
///
/// The strongly connected components are disjoint, so every module is part of at most one cycle.
fn find_cycles(
    graph: &ModuleGraph,
    composes: &FxHashMap<ResolvedVc<EcmascriptCssModule>, CssModuleComposes>,
) -> Result<Vec<Vec<ResolvedVc<EcmascriptCssModule>>>> {
    let mut cycles = Vec::new();
    graph.traverse_cycles(is_composes_edge, |cycle| {
        let cycle: Vec<_> = cycle
            .modules
            .iter()
            .filter_map(|module| ResolvedVc::try_downcast_type::<EcmascriptCssModule>(**module))
            // `traverse_cycles` also visits modules that are only reachable through unused
            // references.
            .filter(|module| composes.contains_key(module))
            .collect();
        if !cycle.is_empty() {
            cycles.push(cycle);
        }
        Ok(())
    })?;
    Ok(cycles)
}

/// The fully expanded classes of `module`, see [`FlattenedCssModuleClasses`].
///
/// This depends on the partial classes of `module` and of every module that it transitively
/// composes from.
#[turbo_tasks::function]
pub(crate) async fn css_module_flattened_classes(
    module: ResolvedVc<EcmascriptCssModule>,
    module_graph: ResolvedVc<ModuleGraph>,
) -> Result<Vc<FlattenedCssModuleClasses>> {
    // Load the partial classes of every module that is transitively composed from, so that the
    // expansion below doesn't need to await.
    let mut partials: FxHashMap<_, ReadRef<PartialCssModuleClasses>> = FxHashMap::default();
    let mut pending = vec![module];
    while !pending.is_empty() {
        let loaded = pending
            .iter()
            .map(async |module| Ok((*module, partial_classes(**module, *module_graph).await?)))
            .try_join()
            .await?;
        let mut next = FxIndexSet::default();
        for (_, partial) in &loaded {
            for (_, classes) in &partial.0 {
                for class in classes {
                    if let PartialCssClass::Composes { module, .. } = class {
                        next.insert(*module);
                    }
                }
            }
        }
        partials.extend(loaded);
        next.retain(|module| !partials.contains_key(module));
        pending = next.into_iter().collect();
    }

    let exports: FxHashMap<_, FxHashMap<_, _>> = partials
        .iter()
        .map(|(module, partial)| {
            let exports = partial
                .0
                .iter()
                .map(|(export, classes)| (export.as_str(), classes.as_slice()))
                .collect();
            (*module, exports)
        })
        .collect();

    let Some(partial) = partials.get(&module) else {
        bail!("the partial classes of a CSS module were not loaded");
    };
    let flattened = partial
        .0
        .iter()
        .map(|(export, classes)| {
            (
                export.clone(),
                expand_references(&exports, module, export, classes),
            )
        })
        .collect();
    Ok(FlattenedCssModuleClasses(flattened).cell())
}

/// The partial classes of every module, by export.
type PartialExports<'a> =
    FxHashMap<ResolvedVc<EcmascriptCssModule>, FxHashMap<&'a str, &'a [PartialCssClass]>>;

/// Expands the references to classes of other modules in the partial `classes` of `export` in
/// `module`.
///
/// This is an iterative depth-first traversal that emits class names in pre-order and expands
/// every referenced export at most once. A reference to an export that was already expanded
/// contributes nothing again: references between modules that are not part of the same cycle
/// can't form a cycle, so all of its class names were already emitted. So the work is linear in
/// the partial classes of the exports that are reachable from `export`.
fn expand_references<'a>(
    exports: &PartialExports<'a>,
    module: ResolvedVc<EcmascriptCssModule>,
    export: &'a str,
    classes: &'a [PartialCssClass],
) -> Vec<String> {
    let mut names = FxIndexSet::default();
    let mut reached = FxHashSet::default();
    reached.insert((module, export));
    let mut stack = vec![classes.iter()];
    while let Some(classes) = stack.last_mut() {
        let Some(class) = classes.next() else {
            stack.pop();
            continue;
        };
        match class {
            PartialCssClass::Name(name) => {
                names.insert(name.as_str());
            }
            PartialCssClass::Composes { module, export } => {
                if reached.insert((*module, export.as_str()))
                    && let Some(classes) = exports
                        .get(module)
                        .and_then(|exports| exports.get(export.as_str()))
                {
                    stack.push(classes.iter());
                }
            }
        }
    }
    names.into_iter().map(str::to_string).collect()
}

/// The partial classes of `module`, see [`PartialCssModuleClasses`].
#[turbo_tasks::function]
async fn partial_classes(
    module: ResolvedVc<EcmascriptCssModule>,
    module_graph: ResolvedVc<ModuleGraph>,
) -> Result<Vc<PartialCssModuleClasses>> {
    let Some(composes) = css_modules_composes(*module_graph).get(&module).await? else {
        bail!(
            "CSS module {} is missing from the module graph",
            turbofmt!("{}", module.ident()).await?
        );
    };

    if let Some(first) = composes.cycle {
        let Some(classes) = cycle_partial_classes(*first, *module_graph)
            .get(&module)
            .await?
        else {
            // The cycle is computed from the same module graph, so a missing entry can only be a
            // transient, eventually consistent read while the graph is being recomputed.
            bail!(
                "CSS module {} is missing from its composes cycle",
                turbofmt!("{}", module.ident()).await?
            );
        };
        return Ok((*classes).clone().cell());
    }

    let classes = module.classes().await?;
    let mut expanded = expand_group(&[GroupModule {
        module,
        classes: &classes,
        targets: &composes.targets,
    }]);
    Ok(expanded.remove(&module).unwrap_or_default().cell())
}

/// The partial classes of all modules of the cycle of CSS modules that starts with `first`.
#[turbo_tasks::function]
async fn cycle_partial_classes(
    first: ResolvedVc<EcmascriptCssModule>,
    module_graph: ResolvedVc<ModuleGraph>,
) -> Result<Vc<CycleCssModuleClasses>> {
    let composes = css_modules_composes(*module_graph);
    let Some(first_composes) = composes.get(&first).await? else {
        bail!(
            "CSS module {} is missing from the module graph",
            turbofmt!("{}", first.ident()).await?
        );
    };

    let members = first_composes
        .cycle_members
        .iter()
        .map(async |module| {
            let Some(module_composes) = composes.get(module).await? else {
                bail!(
                    "CSS module {} is missing from the module graph",
                    turbofmt!("{}", module.ident()).await?
                );
            };
            Ok((*module, module_composes, module.classes().await?))
        })
        .try_join()
        .await?;

    let group: Vec<_> = members
        .iter()
        .map(|(module, composes, classes)| GroupModule {
            module: *module,
            classes,
            targets: &composes.targets,
        })
        .collect();
    Ok(Vc::cell(expand_group(&group)))
}

/// The classes of a single module, see [`ModuleCssClasses`].
///
/// [`ModuleCssClasses`]: crate::module_asset::ModuleCssClasses
type ExportClasses = OrderedAutoMap<String, Vec<ModuleCssClass>>;

/// A module of a group of modules that are expanded together, see [`expand_group`].
struct GroupModule<'a> {
    module: ResolvedVc<EcmascriptCssModule>,
    classes: &'a ExportClasses,
    targets: &'a [(
        ResolvedVc<CssModuleComposeReference>,
        ResolvedVc<EcmascriptCssModule>,
    )],
}

/// Computes the partial classes of every export of `group`, which is either a single module
/// outside of any cycle or all modules of a cycle.
fn expand_group(
    group: &[GroupModule<'_>],
) -> FxHashMap<ResolvedVc<EcmascriptCssModule>, PartialCssModuleClasses> {
    let expander = Expander::new(group);
    group
        .iter()
        .map(|module| {
            let exports = module
                .classes
                .keys()
                .map(|export| {
                    (
                        export.clone(),
                        expander.expand(module.module, export.as_str()),
                    )
                })
                .collect();
            (module.module, PartialCssModuleClasses(exports))
        })
        .collect()
}

type ClassKey<'a> = (ResolvedVc<EcmascriptCssModule>, &'a str);

/// The classes of an export that is being expanded, with their index, which still have to be
/// processed.
type PendingClasses<'a> = std::iter::Enumerate<std::slice::Iter<'a, ModuleCssClass>>;

/// Expands exports depth-first within a group of modules, following local `composes` and
/// `composes: ... from ...` between modules of the group, and keeping references to the classes of
/// modules outside of it.
struct Expander<'a> {
    classes: FxHashMap<ResolvedVc<EcmascriptCssModule>, &'a ExportClasses>,
    /// The CSS module each `composes: ... from ...` reference of the group points to.
    targets: FxHashMap<ResolvedVc<CssModuleComposeReference>, ResolvedVc<EcmascriptCssModule>>,
    /// Maps each export's own (generated) class name back to the export name, per module, so that
    /// local `composes` references can be expanded.
    local_exports: FxHashMap<ResolvedVc<EcmascriptCssModule>, FxHashMap<&'a str, &'a str>>,
}

impl<'a> Expander<'a> {
    fn new(group: &[GroupModule<'a>]) -> Self {
        let local_exports = group
            .iter()
            .map(|module| {
                let names = module
                    .classes
                    .iter()
                    .filter_map(|(export, classes)| match classes.first() {
                        Some(ModuleCssClass::Local { name }) => {
                            Some((name.as_str(), export.as_str()))
                        }
                        _ => None,
                    })
                    .collect();
                (module.module, names)
            })
            .collect();
        Self {
            classes: group
                .iter()
                .map(|module| (module.module, module.classes))
                .collect(),
            targets: group
                .iter()
                .flat_map(|module| module.targets.iter().copied())
                .collect(),
            local_exports,
        }
    }

    /// Returns the partial classes of `export` in `module`.
    ///
    /// This is an iterative depth-first traversal that emits class names and references to
    /// classes of modules outside of the group in pre-order, and expands every export of the group
    /// at most once. An export that was already reached contributes nothing again: either it is
    /// still being expanded (a cycle), or its class names were already emitted. So the work is
    /// linear in the class entries and `composes` edges reachable from `export` within the group,
    /// even when cycles make classes reachable through many different paths.
    fn expand(
        &self,
        module: ResolvedVc<EcmascriptCssModule>,
        export: &'a str,
    ) -> Vec<PartialCssClass> {
        // Starts expanding `export` in `module`, unless it was already reached.
        let enter =
            |module: ResolvedVc<EcmascriptCssModule>,
             export: &'a str,
             reached: &mut FxHashSet<ClassKey<'a>>,
             stack: &mut Vec<(ResolvedVc<EcmascriptCssModule>, PendingClasses<'a>)>| {
                if !reached.insert((module, export)) {
                    return;
                }
                if let Some(classes) = self
                    .classes
                    .get(&module)
                    .and_then(|classes| classes.get(export))
                {
                    stack.push((module, classes.iter().enumerate()));
                }
            };

        let mut result = Vec::new();
        let mut names = FxHashSet::default();
        // The exports of modules outside of the group that are referenced.
        let mut references = FxHashSet::default();
        let mut reached = FxHashSet::default();
        // The exports that are being expanded, innermost last.
        let mut stack = Vec::new();
        enter(module, export, &mut reached, &mut stack);
        while let Some((module, classes)) = stack.last_mut() {
            let module = *module;
            let Some((i, class)) = classes.next() else {
                stack.pop();
                continue;
            };
            let name = match class {
                ModuleCssClass::Local { name } => {
                    // The first entry is the export's own class name.
                    let composed_export = (i > 0)
                        .then(|| {
                            self.local_exports
                                .get(&module)
                                .and_then(|exports| exports.get(name.as_str()))
                                .copied()
                        })
                        .flatten();
                    if let Some(composed_export) = composed_export {
                        enter(module, composed_export, &mut reached, &mut stack);
                        continue;
                    }
                    name
                }
                ModuleCssClass::Global { name } => name,
                ModuleCssClass::Import { original, from } => {
                    // Unresolvable references have no edge in the module graph and are reported by
                    // `CssModuleComposeReference::resolve_reference`.
                    let Some(&target) = self.targets.get(from) else {
                        continue;
                    };
                    if self.classes.contains_key(&target) {
                        enter(target, original, &mut reached, &mut stack);
                    } else if references.insert((target, original.as_str())) {
                        result.push(PartialCssClass::Composes {
                            module: target,
                            export: original.clone(),
                        });
                    }
                    continue;
                }
            };
            if names.insert(name.as_str()) {
                result.push(PartialCssClass::Name(name.clone()));
            }
        }
        result
    }
}
