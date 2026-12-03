//! `TraitMethod` identity must not depend on the address of the `TraitMethod` itself.
//!
//! The `value_trait` macro stores a trait's methods in a `&'static [TraitMethod]` slice. A
//! reference to one of those methods taken in a `static` of another crate (as the `trait_call`
//! code emitted by `#[turbo_tasks::function]` does) can point to a different copy of that slice
//! than the one reachable from the registry.

#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

use turbo_tasks::{
    TraitMethod, TraitType, ValueDefault, ValueToString, Vc,
    macro_helpers::RegistryDef,
    registry::{get_trait, get_trait_type_id},
};

const TRAIT_TYPE: &TraitType = <Box<dyn ValueToString> as RegistryDef<TraitType>>::DEF;

/// Mirrors the `TRAIT_METHOD` static emitted for trait calls, but in a different crate than the
/// one defining the trait.
static CROSS_CRATE_TRAIT_METHOD: &TraitMethod = &TRAIT_TYPE.methods
    [turbo_tasks::macro_helpers::index_of_method_name(TRAIT_TYPE.methods, "to_string")];

#[test]
fn trait_method_eq_and_hash_match_registry_entry() {
    let registry_trait_type = get_trait(get_trait_type_id(TRAIT_TYPE));
    let registry_method = registry_trait_type
        .methods
        .iter()
        .find(|m| m.method_name == "to_string")
        .unwrap();

    assert_eq!(registry_method, CROSS_CRATE_TRAIT_METHOD);

    let hash = |m: &TraitMethod| {
        use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};
        BuildHasherDefault::<DefaultHasher>::default().hash_one(m)
    };
    assert_eq!(hash(registry_method), hash(CROSS_CRATE_TRAIT_METHOD));
}

#[turbo_tasks::value_trait]
trait TwoMethods {
    #[turbo_tasks::function]
    fn first(self: Vc<Self>) -> Vc<()>;
    #[turbo_tasks::function]
    fn second(self: Vc<Self>) -> Vc<()>;
}

#[test]
fn same_index_of_different_traits_is_not_equal() {
    let other: &TraitType = <Box<dyn ValueDefault> as RegistryDef<TraitType>>::DEF;
    let a = &TRAIT_TYPE.methods[0];
    let b = &other.methods[0];
    assert_eq!(a.index, b.index);
    assert_ne!(a, b);
}

#[test]
fn different_indices_of_same_trait_are_not_equal() {
    let methods = <Box<dyn TwoMethods> as RegistryDef<TraitType>>::DEF.methods;
    assert_eq!(methods.len(), 2);
    assert_eq!(methods[0], methods[0]);
    assert_ne!(methods[0], methods[1]);
}
