//! Type definitions for the Next.js manifest formats.

mod chunk_tables;
pub mod client_reference_manifest;
mod encode_uri_component;
pub mod route_bundle_stats;

use anyhow::{Context, Result};
use bincode::{Decode, Encode};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    FxIndexMap, OrderedAutoMap, ReadRef, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt, Vc,
};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack_core::{
    asset::{Asset, AssetContent},
    json::RcJsonRawValue,
    output::{OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsWithReferenced},
};

use crate::{mode::NextMode, next_config::RouteHas};

/// Serializes a manifest that is written to the output directory. It's formatted in development,
/// where it's easier to read when debugging, and compact for production builds to keep the build
/// output small.
pub fn manifest_to_string<T: Serialize + ?Sized>(manifest: &T, mode: NextMode) -> Result<String> {
    Ok(if mode.is_development() {
        serde_json::to_string_pretty(manifest)?
    } else {
        serde_json::to_string(manifest)?
    })
}

#[derive(Serialize, Default, Debug)]
pub struct PagesManifest {
    #[serde(flatten)]
    pub pages: FxIndexMap<RcStr, RcStr>,
}

#[derive(Debug)]
#[turbo_tasks::value(shared)]
pub struct BuildManifest {
    pub output_path: FileSystemPath,
    pub client_relative_path: FileSystemPath,

    pub polyfill_files: Vec<ResolvedVc<Box<dyn OutputAsset>>>,
    /// The standalone browser runtime that applies React's instruction set when
    /// `experimental.externalBrowserRuntime` is enabled. `None` otherwise.
    pub external_browser_runtime_file: Option<ResolvedVc<Box<dyn OutputAsset>>>,
    pub root_main_files: Vec<ResolvedVc<Box<dyn OutputAsset>>>,
    pub pages: OrderedAutoMap<RcStr, ResolvedVc<OutputAssets>>,
    /// Per-page extra files that supplement `root_main_files` for App Router
    /// pages. Serialized as `rootMainFilesTree[page] = [...root_main_files,
    /// ...per_page_files]` so that `required-scripts.tsx` can load the correct
    /// page-specific scripts without polluting the shared `rootMainFiles`.
    pub root_main_files_per_page: OrderedAutoMap<RcStr, Vec<ResolvedVc<Box<dyn OutputAsset>>>>,
    /// Per-page chunk group bootstrap params, as `[chunks, runtimeModuleIds]` JSON tuples, which
    /// the host passes to the shared runtime. Empty when the bootstrap is emitted as a per-route
    /// chunk instead (e.g. dev, or when the shared runtime is disabled).
    pub pages_chunk_group_bootstrap_params: OrderedAutoMap<RcStr, RcJsonRawValue>,
    /// The `globalThis[...]` chunk-loading global the runtime drains.
    pub chunk_loading_global: RcStr,
    /// Determines how the manifest is serialized (see [`manifest_to_string`]).
    pub mode: NextMode,
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for BuildManifest {
    #[turbo_tasks::function]
    async fn references(&self) -> Result<Vc<OutputAssetsWithReferenced>> {
        let chunks: Vec<ReadRef<OutputAssets>> = self.pages.values().try_join().await?;

        let root_main_files = self
            .root_main_files
            .iter()
            .map(async |c| Ok(c.path().await?.has_extension(".js").then_some(*c)))
            .try_flat_join()
            .await?;

        let per_page_files = self
            .root_main_files_per_page
            .values()
            .flatten()
            .copied()
            .collect::<Vec<_>>();

        let references = chunks
            .into_iter()
            .flatten()
            .chain(root_main_files)
            .chain(self.polyfill_files.iter().copied())
            .chain(self.external_browser_runtime_file)
            .chain(per_page_files)
            .collect();

        Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(
            references,
        )))
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for BuildManifest {
    #[turbo_tasks::function]
    async fn path(&self) -> Vc<FileSystemPath> {
        self.output_path.clone().cell()
    }
}

#[turbo_tasks::value_impl]
impl Asset for BuildManifest {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        let client_relative_path = &self.client_relative_path;

        #[derive(Serialize, Default, Debug)]
        #[serde(rename_all = "camelCase")]
        pub struct SerializedBuildManifest<'a> {
            pub dev_files: Vec<RcStr>,
            pub amp_dev_files: Vec<RcStr>,
            pub polyfill_files: Vec<RcStr>,
            #[serde(skip_serializing_if = "Option::is_none")]
            pub external_browser_runtime_file: Option<RcStr>,
            pub low_priority_files: Vec<RcStr>,
            pub root_main_files: Vec<RcStr>,
            pub pages: FxIndexMap<RcStr, Vec<RcStr>>,
            pub amp_first_pages: Vec<RcStr>,
            pub root_main_files_tree: FxIndexMap<RcStr, Vec<RcStr>>,
            // The values are already JSON; store them as `RawValue` so they are emitted verbatim.
            pub pages_chunk_group_bootstrap_params: FxIndexMap<RcStr, &'a RawValue>,
            pub chunk_loading_global: RcStr,
        }

        let pages: Vec<(RcStr, Vec<RcStr>)> = self
            .pages
            .iter()
            .map(async |(k, chunks)| {
                Ok((
                    k.clone(),
                    chunks
                        .await?
                        .iter()
                        .copied()
                        .map(async |chunk| {
                            let chunk_path = chunk.path().await?;
                            Ok(client_relative_path
                                .get_path_to(&chunk_path)
                                .context("client chunk entry path must be inside the client root")?
                                .into())
                        })
                        .try_join()
                        .await?,
                ))
            })
            .try_join()
            .await?;

        let polyfill_files: Vec<RcStr> = self
            .polyfill_files
            .iter()
            .copied()
            .map(async |chunk| {
                let chunk_path = chunk.path().await?;
                Ok(client_relative_path
                    .get_path_to(&chunk_path)
                    .context("failed to resolve client-relative path to polyfill")?
                    .into())
            })
            .try_join()
            .await?;

        let external_browser_runtime_file: Option<RcStr> = match self.external_browser_runtime_file
        {
            Some(chunk) => {
                let chunk_path = chunk.path().await?;
                Some(
                    client_relative_path
                        .get_path_to(&chunk_path)
                        .context(
                            "failed to resolve client-relative path to external browser runtime",
                        )?
                        .into(),
                )
            }
            None => None,
        };

        let root_main_files: Vec<RcStr> = self
            .root_main_files
            .iter()
            .map(async |chunk| {
                let chunk_path = chunk.path().await?;
                if !chunk_path.has_extension(".js") {
                    Ok(None)
                } else {
                    Ok(Some(
                        client_relative_path
                            .get_path_to(&chunk_path)
                            .context("failed to resolve client-relative path to root_main_file")?
                            .into(),
                    ))
                }
            })
            .try_flat_join()
            .await?;

        let root_main_files_tree: Vec<(RcStr, Vec<RcStr>)> = self
            .root_main_files_per_page
            .iter()
            .map(async |(page, per_page_chunks)| {
                let per_page_paths: Vec<RcStr> = per_page_chunks
                    .iter()
                    .copied()
                    .map(async |chunk| {
                        let chunk_path = chunk.path().await?;
                        Ok(client_relative_path
                            .get_path_to(&chunk_path)
                            .context(
                                "failed to resolve client-relative path to per-page root file",
                            )?
                            .into())
                    })
                    .try_join()
                    .await?;
                // Combine the shared root_main_files with this page's extra
                // files so that required-scripts.tsx gets the full list.
                let combined = root_main_files
                    .iter()
                    .cloned()
                    .chain(per_page_paths)
                    .collect();
                Ok((page.clone(), combined))
            })
            .try_join()
            .await?;

        let manifest = SerializedBuildManifest {
            pages: FxIndexMap::from_iter(pages),
            polyfill_files,
            external_browser_runtime_file,
            root_main_files,
            root_main_files_tree: FxIndexMap::from_iter(root_main_files_tree),
            pages_chunk_group_bootstrap_params: self
                .pages_chunk_group_bootstrap_params
                .iter()
                .map(|(k, v)| (k.clone(), &**v))
                .collect(),
            chunk_loading_global: self.chunk_loading_global.clone(),
            ..Default::default()
        };

        Ok(AssetContent::file(
            FileContent::Content(File::from(manifest_to_string(&manifest, self.mode)?)).cell(),
        ))
    }
}

#[derive(Debug)]
#[turbo_tasks::value(shared)]
pub struct ClientBuildManifest {
    pub output_path: FileSystemPath,
    pub client_relative_path: FileSystemPath,

    pub pages: OrderedAutoMap<RcStr, ResolvedVc<Box<dyn OutputAsset>>>,
    /// Determines how the manifest is serialized (see [`manifest_to_string`]).
    pub mode: NextMode,
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for ClientBuildManifest {
    #[turbo_tasks::function]
    async fn references(&self) -> Result<Vc<OutputAssetsWithReferenced>> {
        let chunks: Vec<ResolvedVc<Box<dyn OutputAsset>>> = self.pages.values().copied().collect();
        Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(chunks)))
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for ClientBuildManifest {
    #[turbo_tasks::function]
    async fn path(&self) -> Vc<FileSystemPath> {
        self.output_path.clone().cell()
    }
}

#[turbo_tasks::value_impl]
impl Asset for ClientBuildManifest {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        let client_relative_path = &self.client_relative_path;

        let manifest: FxIndexMap<RcStr, Vec<RcStr>> = self
            .pages
            .iter()
            .map(async |(k, chunk)| {
                Ok((
                    k.clone(),
                    vec![
                        client_relative_path
                            .get_path_to(&*chunk.path().await?)
                            .context("client chunk entry path must be inside the client root")?
                            .into(),
                    ],
                ))
            })
            .try_join()
            .await?
            .into_iter()
            .collect();

        Ok(AssetContent::file(
            FileContent::Content(File::from(manifest_to_string(&manifest, self.mode)?)).cell(),
        ))
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase", tag = "version")]
#[allow(clippy::large_enum_variant)]
pub enum MiddlewaresManifest {
    #[serde(rename = "2")]
    MiddlewaresManifestV2(MiddlewaresManifestV2),
    #[serde(other)]
    Unsupported,
}

impl Default for MiddlewaresManifest {
    fn default() -> Self {
        Self::MiddlewaresManifestV2(Default::default())
    }
}

#[turbo_tasks::task_input]
#[derive(
    Debug, Clone, Hash, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize, Encode, Decode,
)]
#[serde(rename_all = "camelCase", default)]
pub struct ProxyMatcher {
    // When skipped, next.js will fill the field during merging.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub regexp: Option<RcStr>,
    #[serde(skip_serializing_if = "bool_is_true")]
    pub locale: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has: Option<Vec<RouteHas>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing: Option<Vec<RouteHas>>,
    pub original_source: RcStr,
}

impl Default for ProxyMatcher {
    fn default() -> Self {
        Self {
            regexp: None,
            locale: true,
            has: None,
            missing: None,
            original_source: Default::default(),
        }
    }
}

fn bool_is_true(b: &bool) -> bool {
    *b
}

#[derive(Serialize, Default, Debug)]
pub struct EdgeFunctionDefinition {
    pub files: Vec<RcStr>,
    pub name: RcStr,
    pub page: RcStr,
    pub entrypoint: RcStr,
    pub matchers: Vec<ProxyMatcher>,
    pub wasm: Vec<AssetBinding>,
    pub assets: Vec<AssetBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub regions: Option<Regions>,
    pub env: FxIndexMap<RcStr, RcStr>,
}

#[derive(Serialize, Default, Debug)]
pub struct InstrumentationDefinition {
    pub files: Vec<RcStr>,
    pub name: RcStr,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub wasm: Vec<AssetBinding>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub assets: Vec<AssetBinding>,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AssetBinding {
    pub name: RcStr,
    pub file_path: RcStr,
}

#[derive(Serialize, Debug)]
#[serde(untagged)]
pub enum Regions {
    Multiple(Vec<RcStr>),
    Single(RcStr),
}

#[derive(Serialize, Default, Debug)]
pub struct MiddlewaresManifestV2 {
    pub sorted_middleware: Vec<RcStr>,
    pub middleware: FxIndexMap<RcStr, EdgeFunctionDefinition>,
    pub instrumentation: Option<InstrumentationDefinition>,
    pub functions: FxIndexMap<RcStr, EdgeFunctionDefinition>,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReactLoadableManifest {
    #[serde(flatten)]
    pub manifest: FxIndexMap<RcStr, ReactLoadableManifestEntry>,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReactLoadableManifestEntry {
    pub id: u32,
    pub files: Vec<RcStr>,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NextFontManifest {
    pub pages: FxIndexMap<RcStr, Vec<RcStr>>,
    pub app: FxIndexMap<RcStr, Vec<RcStr>>,
    pub app_using_size_adjust: bool,
    pub pages_using_size_adjust: bool,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AppPathsManifest {
    #[serde(flatten)]
    pub edge_server_app_paths: PagesManifest,
    #[serde(flatten)]
    pub node_server_app_paths: PagesManifest,
}

// A struct represent a single entry in react-loadable-manifest.json.
// The manifest is in a format of:
// { [`${origin} -> ${imported}`]: { id: `${origin} -> ${imported}`, files:
// string[] } }
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoadableManifest {
    pub id: ModuleId,
    pub files: Vec<RcStr>,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerReferenceManifest<'a> {
    /// A map from hashed action name to the runtime module we that exports it.
    pub node: FxIndexMap<&'a str, ActionManifestEntry<'a>>,
    /// A map from hashed action name to the runtime module we that exports it.
    pub edge: FxIndexMap<&'a str, ActionManifestEntry<'a>>,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ActionManifestEntry<'a> {
    /// A mapping from the page that uses the server action to the runtime
    /// module that exports it.
    pub workers: FxIndexMap<&'a str, ActionManifestWorkerEntry<'a>>,

    #[serde(rename = "exportedName")]
    pub exported_name: &'a str,

    pub filename: &'a str,

    /// Durability metadata for `"use cache"` functions, keyed by a hash of the
    /// metadata itself (code hash and runtime env vars). Workers reference an
    /// item by that key, because most workers share the same value (but not all
    /// of them, e.g. when the chunking context differs). Equal keys have equal
    /// metadata, so merging manifests needs no deduplication.
    #[serde(skip_serializing_if = "FxIndexMap::is_empty")]
    pub durability: FxIndexMap<&'a str, ActionManifestEntryDurability<'a>>,

    /// Source location line number (1-indexed), if available
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,

    /// Source location column number (1-indexed), if available
    #[serde(skip_serializing_if = "Option::is_none")]
    pub col: Option<u32>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ActionManifestWorkerEntry<'a> {
    pub module_id: ActionManifestModuleId<'a>,
    #[serde(rename = "async")]
    pub is_async: bool,
    /// The key into the entry's `durability` map.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub durability: Option<&'a str>,
    /// The sorted root param dependencies collected from the cache module's
    /// graph. An empty list means that collection found no root params. The
    /// build omits this field when it does not collect dependencies for the
    /// module.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_param_dependencies: Option<&'a [RcStr]>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ActionManifestEntryDurability<'a> {
    pub code_hash: &'a str,
    pub runtime_env_vars_read: &'a [RcStr],
    pub runtime_env_vars_existence: &'a [RcStr],
}

#[derive(Serialize, Debug, Clone)]
#[serde(untagged)]
pub enum ActionManifestModuleId<'a> {
    String(&'a str),
    Number(u64),
}

#[turbo_tasks::task_input]
#[derive(
    Debug, Copy, Clone, Hash, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize, Encode, Decode,
)]
#[serde(rename_all = "kebab-case")]
pub enum ActionLayer {
    Rsc,
    ActionBrowser,
}

#[derive(Serialize, Debug, Eq, PartialEq, Hash, Clone)]
#[serde(rename_all = "camelCase")]
#[serde(untagged)]
pub enum ModuleId {
    String(RcStr),
    Number(u64),
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FontManifest(pub Vec<FontManifestEntry>);

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FontManifestEntry {
    pub url: RcStr,
    pub content: RcStr,
}

#[cfg(test)]
mod tests {
    use turbo_rcstr::rcstr;

    use super::*;

    #[test]
    fn test_middleware_matcher_serialization() {
        let matchers = vec![
            ProxyMatcher {
                regexp: None,
                locale: false,
                has: None,
                missing: None,
                original_source: rcstr!(""),
            },
            ProxyMatcher {
                regexp: Some(rcstr!(".*")),
                locale: true,
                has: Some(vec![RouteHas::Query {
                    key: rcstr!("foo"),
                    value: None,
                }]),
                missing: Some(vec![RouteHas::Query {
                    key: rcstr!("bar"),
                    value: Some(rcstr!("value")),
                }]),
                original_source: rcstr!("source"),
            },
        ];

        let serialized = serde_json::to_string(&matchers).unwrap();
        let deserialized: Vec<ProxyMatcher> = serde_json::from_str(&serialized).unwrap();

        assert_eq!(matchers, deserialized);
    }
}
