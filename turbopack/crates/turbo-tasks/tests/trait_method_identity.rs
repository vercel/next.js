//! `TraitMethod` identity must not depend on the address of the `TraitMethod` itself.
//!
//! The `value_trait` macro stores a trait's methods in a `&'static [TraitMethod]` slice. A
//! reference to one of those methods taken in a `static` of another crate (as the `trait_call`
//! code emitted by `#[turbo_tasks::function]` does) can point to a different copy of that slice
//! than the one reachable from the registry.

use turbo_tasks::{
    TraitMethod, TraitType, ValueToString,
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

#[test]
fn trait_methods_of_different_traits_are_not_equal() {
    let other: &TraitType =
        <Box<dyn turbo_tasks::debug::ValueDebug> as RegistryDef<TraitType>>::DEF;
    for a in TRAIT_TYPE.methods {
        for b in other.methods {
            assert_ne!(a, b);
        }
    }
    for (i, a) in TRAIT_TYPE.methods.iter().enumerate() {
        for (j, b) in TRAIT_TYPE.methods.iter().enumerate() {
            assert_eq!(i == j, a == b);
        }
    }
}
