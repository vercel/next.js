use rustc_hash::{FxHashMap, FxHashSet};
use swc_core::ecma::ast::Id;

use super::{ConditionalKind, Effect, EffectArg, EffectsBlock, VarGraph};
use crate::analyzer::{BumpVec, JsValue};

/// Knows which variables of a [`VarGraph`] can link to an *external reference*: a value that
/// originates outside of the module, i.e. a free variable (e.g. `require` or `process`), an import,
/// or `import.meta`. All other values are *internal references*.
///
/// Every well-known value and every value with a definable name originates from an external
/// reference. Most effects only matter when their value is one of these, so an effect on an
/// internal reference can be skipped without linking its value. In bundled or minified modules
/// that's the case for most effects.
///
/// Aliases are followed transitively, through the same [`VarGraph::values`] that linking
/// substitutes: in `var r = require; var s = r; s.context("./dir")`, both `r` and `s` are external
/// references. A variable with multiple assignments is external when any of them is. This
/// over-approximates: a value may be considered external although it links to something unknown,
/// but a value that links to an external reference is never considered internal.
///
/// This doesn't consider the values of function arguments, so it must not be used while there are
/// known values for them.
pub struct ExternalReferences {
    variables: FxHashSet<Id>,
}

impl ExternalReferences {
    pub fn new(graph: &VarGraph<'_>) -> Self {
        let mut variables = FxHashSet::default();
        let mut queue = Vec::new();
        // The variables whose value contains the key.
        let mut dependents = FxHashMap::<Id, Vec<&Id>>::default();
        for (id, value) in &graph.values {
            let mut reaches_external = false;
            value.visit(&mut |value| match value {
                JsValue::Variable(dependency) => {
                    dependents.entry(dependency.clone()).or_default().push(id);
                }
                value => reaches_external |= is_external_reference(value),
            });
            if reaches_external {
                queue.push(id);
            }
        }
        while let Some(id) = queue.pop() {
            if !variables.contains(id) {
                variables.insert(id.clone());
                queue.extend(dependents.remove(id).into_iter().flatten());
            }
        }
        Self { variables }
    }

    /// Whether linking `value` might lead to an external reference.
    pub fn can_reach(&self, value: &JsValue<'_>) -> bool {
        match value {
            JsValue::Variable(id) => self.variables.contains(id),
            value if is_external_reference(value) => true,
            value => {
                let mut result = false;
                value.for_each_children(&mut |child| result = result || self.can_reach(child));
                result
            }
        }
    }

    /// Removes the effects of all conditionals that only contain effects that don't matter when
    /// tracing references (without code generation). Returns whether any effect matters.
    pub fn prune_conditionals(&self, effects: &mut [Effect<'_>]) -> bool {
        let mut result = false;
        for effect in effects {
            result |= match effect {
                Effect::Conditional { kind, .. } => {
                    let mut matters = false;
                    kind.for_each_block_mut(&mut |block| {
                        matters |= self.prune_conditionals(&mut block.effects);
                    });
                    if !matters {
                        kind.for_each_block_mut(&mut |block| {
                            block.effects = BumpVec::new().into_boxed_slice();
                        });
                    }
                    matters
                }
                Effect::Call { func, args, .. } => self.can_reach(func) | self.prune_args(args),
                // When this calls e.g. `Array.prototype.map`, external references can reach the
                // effects of the closure via its arguments.
                Effect::MemberCall { obj, prop, .. }
                    if self.can_reach(obj) || self.can_reach(prop) =>
                {
                    true
                }
                Effect::MemberCall { args, .. } => self.prune_args(args),
                Effect::Member {
                    obj,
                    base_effects: effects,
                    ..
                }
                | Effect::In {
                    right: obj,
                    effects,
                    ..
                } => self.can_reach(obj) | self.prune_conditionals(effects),
                Effect::DestructuredMember { obj, .. } => self.can_reach(obj),
                Effect::ImportedBinding { .. }
                | Effect::FreeVar { .. }
                | Effect::TypeOf { .. }
                | Effect::ImportMeta { .. }
                | Effect::DynamicImport { .. }
                | Effect::Unreachable { .. } => true,
            };
        }
        result
    }

    fn prune_args(&self, args: &mut [EffectArg<'_>]) -> bool {
        let mut result = false;
        for arg in args {
            result |= self.prune_conditionals(match arg {
                EffectArg::Value(_, effects) | EffectArg::Spread(effects) => effects,
                EffectArg::Closure(_, block) => &mut block.effects,
            });
        }
        result
    }
}

/// Whether `value` itself is an external reference, without considering its children.
pub(crate) fn is_external_reference(value: &JsValue<'_>) -> bool {
    matches!(
        value,
        JsValue::FreeVar(_)
            | JsValue::Module(_)
            | JsValue::WellKnownObject(_)
            | JsValue::WellKnownFunction(_)
    )
}

impl<'a> ConditionalKind<'a> {
    fn for_each_block_mut(&mut self, visitor: &mut impl FnMut(&mut EffectsBlock<'a>)) {
        match self {
            ConditionalKind::If { then: block }
            | ConditionalKind::Else { r#else: block }
            | ConditionalKind::And { expr: block }
            | ConditionalKind::Or { expr: block }
            | ConditionalKind::NullishCoalescing { expr: block }
            | ConditionalKind::Labeled { body: block } => visitor(block),
            ConditionalKind::IfElse { then, r#else }
            | ConditionalKind::Ternary { then, r#else } => {
                visitor(then);
                visitor(r#else);
            }
            ConditionalKind::IfElseMultiple { then, r#else } => {
                then.iter_mut().chain(r#else.iter_mut()).for_each(visitor)
            }
        }
    }

    /// Whether there are no effects that depend on the condition.
    pub fn is_empty(&self) -> bool {
        match self {
            ConditionalKind::If { then: block }
            | ConditionalKind::Else { r#else: block }
            | ConditionalKind::And { expr: block }
            | ConditionalKind::Or { expr: block }
            | ConditionalKind::NullishCoalescing { expr: block }
            | ConditionalKind::Labeled { body: block } => block.is_empty(),
            ConditionalKind::IfElse { then, r#else }
            | ConditionalKind::Ternary { then, r#else } => then.is_empty() && r#else.is_empty(),
            ConditionalKind::IfElseMultiple { then, r#else } => then
                .iter()
                .chain(r#else.iter())
                .all(|block| block.is_empty()),
        }
    }
}
