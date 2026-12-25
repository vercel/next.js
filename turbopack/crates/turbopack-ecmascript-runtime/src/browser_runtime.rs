use std::io::Write;

use anyhow::Result;
use indoc::writedoc;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbopack_core::{
    chunk::{AssetSuffix, ChunkLoadRetry, CrossOrigin},
    code_builder::{Code, CodeBuilder},
    context::AssetContext,
    environment::ChunkLoading,
    source_map::SourceMapGenerationOptions,
};
use turbopack_ecmascript::{runtime_functions::EcmascriptRuntimeCapabilities, utils::StringifyJs};

use crate::{RuntimeType, embed_js::embed_static_code};

pub fn chunk_update_listeners_global_name(chunk_loading_global: &str) -> String {
    format!("{chunk_loading_global}_CHUNK_UPDATE_LISTENERS")
}

#[cfg(test)]
mod tests {
    use super::chunk_update_listeners_global_name;

    #[test]
    fn scopes_chunk_update_listeners_to_chunk_loading_global() {
        assert_eq!(
            chunk_update_listeners_global_name("TURBOPACK_APP"),
            "TURBOPACK_APP_CHUNK_UPDATE_LISTENERS"
        );
    }
}

#[turbo_tasks::value(shared, task_input)]
#[derive(Debug, Clone, Hash)]
pub struct BrowserRuntimeOptions {
    pub include_async_module_runtime: bool,
    pub support_component_chunks: bool,
    pub support_module_federation: bool,
    pub bootstrap_metadata_attribute: Option<RcStr>,
    pub capabilities: EcmascriptRuntimeCapabilities,
}

/// Returns the code for the ECMAScript runtime.
#[turbo_tasks::function]
pub async fn get_browser_runtime_code(
    asset_context: ResolvedVc<Box<dyn AssetContext>>,
    source_map_generation_options: SourceMapGenerationOptions,
    chunk_base_path: Vc<Option<RcStr>>,
    asset_suffix: Vc<AssetSuffix>,
    runtime_type: RuntimeType,
    output_root_to_root_path: RcStr,
    chunk_loading_global: Vc<RcStr>,
    cross_origin: Vc<CrossOrigin>,
    chunk_load_retry: Vc<ChunkLoadRetry>,
    chunk_loading: Vc<ChunkLoading>,
    options: BrowserRuntimeOptions,
) -> Result<Vc<Code>> {
    let BrowserRuntimeOptions {
        include_async_module_runtime,
        support_component_chunks,
        support_module_federation,
        bootstrap_metadata_attribute,
        capabilities,
    } = options;
    let support_hmr = matches!(runtime_type, RuntimeType::Development);
    let support_dynamic_export =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::DYNAMIC_EXPORT);
    let support_module_context =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::MODULE_CONTEXT);
    let support_relative_url =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::RELATIVE_URL);
    let support_async_loader = support_hmr
        || support_module_context
        || capabilities.contains(EcmascriptRuntimeCapabilities::ASYNC_LOADER);
    let support_runtime_require =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::RUNTIME_REQUIRE);
    let support_require_stub =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::REQUIRE_STUB);
    let support_load_chunk =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::LOAD_CHUNK);
    let support_resolve_module_id_path =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::RESOLVE_MODULE_ID_PATH);
    let support_resolve_absolute_path =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::RESOLVE_ABSOLUTE_PATH);
    let support_resolve_file_url =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::RESOLVE_FILE_URL);
    let support_export_url =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::EXPORT_URL);
    let support_css_chunk_loader =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::CSS_CHUNK_LOADER);
    let support_worker_runtime =
        support_hmr || capabilities.contains(EcmascriptRuntimeCapabilities::WORKER_RUNTIME);
    let asset_context = *asset_context;
    let environment = asset_context.compile_time_info().environment();

    let shared_runtime_utils_code =
        embed_static_code(asset_context, rcstr!("shared/runtime/runtime-utils.ts"));

    let mut runtime_base_code = vec!["browser/runtime/base/runtime-base.ts"];
    match runtime_type {
        RuntimeType::Production => runtime_base_code.push("browser/runtime/base/build-base.ts"),
        RuntimeType::Development => {
            runtime_base_code.push("shared/runtime/hmr-runtime.ts");
            runtime_base_code.push("browser/runtime/base/dev-base.ts");
        }
        #[cfg(feature = "test")]
        RuntimeType::Dummy => {
            panic!("This configuration is not supported in the browser runtime")
        }
    }

    let chunk_loading = &*chunk_loading.await?;

    let mut runtime_backend_code = vec![];
    match (chunk_loading, runtime_type) {
        // The self-contained backend performs no runtime chunk loading and registers chunks only
        // via `globalThis`/`self` (no DOM).
        (ChunkLoading::Edge | ChunkLoading::SingleChunk, RuntimeType::Development) => {
            runtime_backend_code
                .push("browser/runtime/self-contained/runtime-backend-self-contained.ts");
            runtime_backend_code
                .push("browser/runtime/self-contained/dev-backend-self-contained.ts");
        }
        (ChunkLoading::Edge | ChunkLoading::SingleChunk, RuntimeType::Production) => {
            runtime_backend_code
                .push("browser/runtime/self-contained/runtime-backend-self-contained.ts");
        }
        // This case should never be hit.
        (ChunkLoading::NodeJs, _) => {
            panic!("Node.js runtime is not supported in the browser runtime!")
        }
        (ChunkLoading::Dom, RuntimeType::Development) => {
            runtime_backend_code.push("browser/runtime/dom/runtime-backend-dom.ts");
            runtime_backend_code.push("browser/runtime/dom/dev-backend-dom.ts");
        }
        (ChunkLoading::Dom, RuntimeType::Production) => {
            runtime_backend_code.push("browser/runtime/dom/runtime-backend-dom.ts");
        }

        #[cfg(feature = "test")]
        (_, RuntimeType::Dummy) => {
            panic!("This configuration is not supported in the browser runtime")
        }
    };
    // Do not rely on the JS minifier to remove the unreferenced loaders and their helpers.
    if support_css_chunk_loader && matches!(chunk_loading, ChunkLoading::Dom) {
        runtime_backend_code.push("browser/runtime/dom/css-chunk-loader.ts");
    }
    if support_module_federation && matches!(chunk_loading, ChunkLoading::Dom) {
        runtime_backend_code.push("browser/runtime/dom/external-script-loader.ts");
    }

    let mut code: CodeBuilder = CodeBuilder::new(false, source_map_generation_options);
    let relative_root_path = output_root_to_root_path;
    let chunk_base_path = chunk_base_path.await?;
    let chunk_base_path = chunk_base_path.as_ref().map_or("", |f| f.as_str());
    let asset_suffix = asset_suffix.await?;
    let chunk_loading_global = chunk_loading_global.await?;
    let cross_origin = *cross_origin.await?;
    let chunk_lists_global = format!("{}_CHUNK_LISTS", chunk_loading_global);
    let chunk_update_listeners_global =
        chunk_update_listeners_global_name(chunk_loading_global.as_str());

    if *environment
        .runtime_versions()
        .supports_arrow_functions()
        .await?
    {
        code += "(() => {\n";
    } else {
        code += "(function(){\n";
    }

    // A shared runtime can execute before any async chunk has initialized the chunk queue.
    // Treat a missing queue as empty, but return when another runtime has already installed its
    // registry object.
    writedoc!(
        code,
        r#"
            var chunksToRegister = globalThis[{}];
            if (chunksToRegister === undefined) {{
                chunksToRegister = [];
            }} else if (!Array.isArray(chunksToRegister)) {{
                return;
            }}

            var CHUNK_BASE_PATH = {};
            var RELATIVE_ROOT_PATH = {};
            var RUNTIME_PUBLIC_PATH = {};
            const SUPPORT_COMPONENT_CHUNKS = {};
            const SUPPORT_MODULE_FEDERATION = {};
            const SUPPORT_HMR = {};
            const SUPPORT_MODULE_WITH_DIRECTION = {};
            const SUPPORT_ASYNC_LOADER = {};
            const SUPPORT_RUNTIME_REQUIRE = {};
            const SUPPORT_REQUIRE_STUB = {};
            const SUPPORT_LOAD_CHUNK = {};
            const SUPPORT_RESOLVE_MODULE_ID_PATH = {};
            const SUPPORT_RESOLVE_ABSOLUTE_PATH = {};
            const SUPPORT_RESOLVE_FILE_URL = {};
            const SUPPORT_EXPORT_URL = {};
            const SUPPORT_CSS_CHUNK_LOADER = {};
            const SUPPORT_WORKER_RUNTIME = {};
        "#,
        StringifyJs(&chunk_loading_global),
        StringifyJs(chunk_base_path),
        StringifyJs(relative_root_path.as_str()),
        StringifyJs(chunk_base_path),
        support_component_chunks,
        support_module_federation,
        support_hmr,
        support_hmr,
        support_async_loader,
        support_runtime_require,
        support_require_stub,
        support_load_chunk,
        support_resolve_module_id_path,
        support_resolve_absolute_path,
        support_resolve_file_url,
        support_export_url,
        support_css_chunk_loader,
        support_worker_runtime,
    )?;

    if matches!(runtime_type, RuntimeType::Development) {
        writedoc!(
            code,
            r#"
                globalThis[{chunk_update_listeners_global}] ||= [];
                var CHUNK_UPDATE_LISTENERS = {{
                    push: (registration) => globalThis[{chunk_update_listeners_global}].push(registration),
                }};
            "#,
            chunk_update_listeners_global = StringifyJs(&chunk_update_listeners_global),
        )?;
    }

    match &*asset_suffix {
        AssetSuffix::None => {
            writedoc!(
                code,
                r#"
                    var ASSET_SUFFIX = "";
                "#
            )?;
        }
        AssetSuffix::Constant(suffix) => {
            writedoc!(
                code,
                r#"
                    var ASSET_SUFFIX = {};
                "#,
                StringifyJs(suffix.as_str())
            )?;
        }
        AssetSuffix::Inferred => {
            if matches!(
                chunk_loading,
                ChunkLoading::Edge | ChunkLoading::SingleChunk
            ) {
                panic!("AssetSuffix::Inferred is not supported in Edge or single-chunk runtimes");
            }
            writedoc!(
                code,
                r#"
                    var ASSET_SUFFIX = getAssetSuffixFromScriptSrc();
                "#
            )?;
        }
        AssetSuffix::FromGlobal(global_name) => {
            writedoc!(
                code,
                r#"
                    var ASSET_SUFFIX = globalThis[{}] || "";
                "#,
                StringifyJs(global_name)
            )?;
        }
    }

    let cross_origin = cross_origin.as_str();
    writedoc!(
        code,
        r#"
            var CROSS_ORIGIN = {};
        "#,
        StringifyJs(&cross_origin)
    )?;

    // The chunk-load retry policy is owned by the framework (e.g. Next.js) and
    // passed in via the chunking context, so the runtime never hard-codes it.
    let chunk_load_retry = *chunk_load_retry.await?;
    writedoc!(
        code,
        r#"
            var CHUNK_LOAD_RETRY_MAX_ATTEMPTS = {};
            var CHUNK_LOAD_RETRY_BASE_DELAY_MS = {};
            var CHUNK_LOAD_RETRY_MAX_JITTER_MS = {};
        "#,
        chunk_load_retry.max_retry_attempts,
        chunk_load_retry.base_delay_ms,
        chunk_load_retry.max_jitter_ms,
    )?;

    code.push_code(&*shared_runtime_utils_code.await?)?;
    if support_dynamic_export {
        code.push_code(
            &*embed_static_code(asset_context, rcstr!("shared/runtime/dynamic-export.ts")).await?,
        )?;
    }
    if support_module_context {
        code.push_code(
            &*embed_static_code(asset_context, rcstr!("shared/runtime/module-context.ts")).await?,
        )?;
    }
    if support_relative_url {
        code.push_code(
            &*embed_static_code(asset_context, rcstr!("shared/runtime/relative-url.ts")).await?,
        )?;
    }
    if support_module_federation {
        code.push_code(
            &*embed_static_code(asset_context, rcstr!("shared/runtime/module-federation.ts"))
                .await?,
        )?;
    }
    if include_async_module_runtime {
        code.push_code(
            &*embed_static_code(asset_context, rcstr!("shared/runtime/async-module.ts")).await?,
        )?;
    }
    for runtime_code in runtime_base_code {
        code.push_code(&*embed_static_code(asset_context, runtime_code.into()).await?)?;
    }
    if support_module_federation {
        code.push_code(
            &*embed_static_code(
                asset_context,
                rcstr!("browser/runtime/base/module-federation.ts"),
            )
            .await?,
        )?;
    }

    if *environment.supports_commonjs_externals().await? {
        code.push_code(
            &*embed_static_code(asset_context, rcstr!("shared-node/base-externals-utils.ts"))
                .await?,
        )?;
    }
    if *environment.node_externals().await? {
        code.push_code(
            &*embed_static_code(asset_context, rcstr!("shared-node/node-externals-utils.ts"))
                .await?,
        )?;
    }
    for backend_code in runtime_backend_code {
        code.push_code(&*embed_static_code(asset_context, backend_code.into()).await?)?;
    }

    // Registering chunks/chunk lists depends on the BACKEND variable set by the specific
    // runtime code, so it must be appended after it. `registerChunk` handles both queued forms:
    // chunk-registration arrays and inlined entry-only params objects.
    writedoc!(
        code,
        r#"
            globalThis[{chunk_loading_global}] = {{ push: registerChunk }};
            chunksToRegister.forEach(registerChunk);
        "#,
        chunk_loading_global = StringifyJs(&chunk_loading_global),
    )?;
    if matches!(runtime_type, RuntimeType::Development) {
        writedoc!(
            code,
            r#"
            var chunkListsToRegister = globalThis[{chunk_lists_global}] || [];
            globalThis[{chunk_lists_global}] = {{ push: registerChunkList }};
            chunkListsToRegister.forEach(registerChunkList);
        "#,
            chunk_lists_global = StringifyJs(&chunk_lists_global),
        )?;
    }
    if matches!(chunk_loading, ChunkLoading::Dom)
        && let Some(attribute) = &bootstrap_metadata_attribute
    {
        code.push_code(
            &*embed_static_code(
                asset_context,
                rcstr!("browser/runtime/dom/bootstrap-metadata.ts"),
            )
            .await?,
        )?;
        writedoc!(
            code,
            "registerBootstrapMetadata({}, registerChunk);",
            StringifyJs(attribute),
        )?;
    }
    writedoc!(
        code,
        r#"
            }})();
        "#
    )?;

    Ok(Code::cell(code.build()))
}

/// Returns the code for the ECMAScript worker entrypoint bootstrap.
pub fn get_worker_runtime_code(asset_context: Vc<Box<dyn AssetContext>>) -> Result<Vc<Code>> {
    Ok(embed_static_code(
        asset_context,
        rcstr!("browser/runtime/base/worker-entrypoint.ts"),
    ))
}
