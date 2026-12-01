#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![feature(impl_trait_in_assoc_type)]

mod additional_roots;
pub mod aggregate_hmr;
pub mod analyze;
mod app;
mod asset_hashes_manifest;
mod client_references;
mod dynamic_imports;
mod empty;
pub mod entrypoints;
mod font;
mod go_config;
mod instrumentation;
mod loadable_manifest;
mod middleware;
mod module_graph;
pub mod next_server_nft;
mod nft;
mod nft_json;
mod nft_json_builder;
pub mod operation;
mod pages;
mod path_utils;
pub mod paths;
pub mod project;
pub mod project_asset_hashes_manifest;
pub mod route;
pub mod route_activation;
pub mod route_bundle_stats;
pub mod routes_hashes_manifest;
mod server_actions;
mod service_worker;
pub mod shutdown;
mod sri_manifest;
mod versioned_content_map;
