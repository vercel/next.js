#![feature(min_specialization)]
#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![feature(impl_trait_in_assoc_type)]
#![feature(map_try_insert)]
#![feature(hash_set_entry)]

use turbo_rcstr::{RcStr, rcstr};

pub mod asset;
pub mod changed;
pub mod chunk;
pub mod code_builder;
pub mod compile_time_info;
pub mod condition;
pub mod context;
pub mod data_uri_source;
pub mod debug_id;
pub mod emit_collect;
pub mod emitted_output;
pub mod environment;
pub mod file_source;
pub mod generated_code_source;
pub mod ident;
pub mod introspect;
pub mod issue;
pub mod json;
pub mod loader;
pub mod module;
pub mod module_graph;
pub mod node_addon_module;
pub mod output;
pub mod package_json;
pub mod proxied_asset;
pub mod raw_module;
pub mod raw_output;
pub mod rebase;
pub mod reference;
pub mod reference_type;
pub mod renamed_source;
pub mod resolve;
pub mod server_fs;
pub mod source;
pub mod source_map;
pub mod source_pos;
pub mod source_transform;
pub mod source_with_turbopack_module_type;
pub mod target;
pub mod update_instruction;
mod utils;
pub mod version;
pub mod virtual_output;
pub mod virtual_source;

pub mod virtual_fs {
    pub use turbo_tasks_fs::VirtualFileSystem;
}

#[doc = include_str!("../chunking.md")]
pub mod _chunking {}

#[doc = include_str!("../layers.md")]
pub mod _layers {}

pub const PROJECT_FILESYSTEM_NAME_STR: &str = "project";
pub static PROJECT_FILESYSTEM_NAME: RcStr = rcstr!(PROJECT_FILESYSTEM_NAME_STR);
pub const SOURCE_URL_PROTOCOL_STR: &str = "turbopack:";
pub static SOURCE_URL_PROTOCOL: RcStr = rcstr!(SOURCE_URL_PROTOCOL_STR);

#[doc(hidden)]
pub mod __private {
    pub use turbo_tasks::OrderedAutoMap;
}
