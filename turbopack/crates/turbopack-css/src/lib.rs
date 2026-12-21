#![feature(min_specialization)]
#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

mod asset;
pub mod chunk;
mod code_gen;
pub mod embed;
pub mod emit_options;
mod lifetime_util;
mod module_asset;
mod module_composes;
pub(crate) mod process;
pub(crate) mod references;

use bincode::{Decode, Encode};

use crate::references::import::ImportAssetReference;
pub use crate::{
    asset::CssModule,
    module_asset::{EcmascriptCssModule, css_module_facade_source},
    process::*,
};

#[turbo_tasks::task_input]
#[derive(PartialOrd, Ord, Eq, PartialEq, Hash, Debug, Copy, Clone, Default, Encode, Decode)]
pub enum CssModuleType {
    /// Default parsing mode.
    #[default]
    Default,
    /// The CSS is parsed as CSS modules.
    Module,
}

/// User-specified lightningcss feature flags (from `experimental.lightningCssFeatures`).
///
/// Both fields are raw `Features` bitmasks. `include` bits are OR-ed into the
/// default feature set; `exclude` bits are masked off.
#[turbo_tasks::value(shared, serialization = "auto", task_input)]
#[derive(PartialOrd, Ord, Hash, Copy, Clone, Debug, Default)]
pub struct LightningCssFeatureFlags {
    pub include: u32,
    pub exclude: u32,
}
