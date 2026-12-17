use anyhow::Result;
use turbo_rcstr::rcstr;
use turbo_tasks::{ResolvedVc, Vc};
use turbopack_core::{
    chunk::ChunkGroupType,
    code_builder::{Code, CodeBuilder},
    context::AssetContext,
    source_map::SourceMapGenerationOptions,
};

use crate::{RuntimeType, embed_js::embed_static_code};

/// Returns the code for the Node.js ECMAScript runtime.
#[turbo_tasks::function]
pub async fn get_nodejs_runtime_code(
    asset_context: ResolvedVc<Box<dyn AssetContext>>,
    source_map_generation_options: SourceMapGenerationOptions,
    runtime_type: RuntimeType,
    include_async_module_runtime: bool,
    ty: ChunkGroupType,
) -> Result<Vc<Code>> {
    let asset_context = *asset_context;

    let shared_runtime_utils_code =
        embed_static_code(asset_context, rcstr!("shared/runtime/runtime-utils.ts"));
    let shared_base_external_utils_code =
        embed_static_code(asset_context, rcstr!("shared-node/base-externals-utils.ts"));
    let shared_node_external_utils_code =
        embed_static_code(asset_context, rcstr!("shared-node/node-externals-utils.ts"));
    // Runtime base is shared between production and development
    let runtime_base_code =
        embed_static_code(asset_context, rcstr!("nodejs/runtime/runtime-base.ts"));

    let mut code = CodeBuilder::new(false, source_map_generation_options);
    if ty == ChunkGroupType::Evaluated {
        code += "{\n";
    }

    code.push_code(&*shared_runtime_utils_code.await?)?;
    if include_async_module_runtime {
        code.push_code(
            &*embed_static_code(asset_context, rcstr!("shared/runtime/async-module.ts")).await?,
        )?;
    }
    code.push_code(&*shared_base_external_utils_code.await?)?;
    code.push_code(&*shared_node_external_utils_code.await?)?;
    code.push_code(&*runtime_base_code.await?)?;

    match runtime_type {
        RuntimeType::Production => {
            code.push_code(
                &*embed_static_code(asset_context, rcstr!("nodejs/runtime/build-base.ts")).await?,
            )?;
            code.push_code(
                &*embed_static_code(
                    asset_context,
                    match ty {
                        ChunkGroupType::Evaluated => rcstr!("nodejs/runtime/build-evaluated.ts"),
                        ChunkGroupType::Entry => rcstr!("nodejs/runtime/build-entry.ts"),
                    },
                )
                .await?,
            )?;
        }
        RuntimeType::Development => {
            // Include shared HMR runtime (includes instantiateModuleShared, etc.)
            code.push_code(
                &*embed_static_code(asset_context, rcstr!("shared/runtime/hmr-runtime.ts")).await?,
            )?;

            // Include Node.js-specific dev runtime
            code.push_code(
                &*embed_static_code(asset_context, rcstr!("nodejs/runtime/dev-base.ts")).await?,
            )?;

            code.push_code(
                &*embed_static_code(
                    asset_context,
                    match ty {
                        ChunkGroupType::Evaluated => rcstr!("nodejs/runtime/dev-evaluated.ts"),
                        ChunkGroupType::Entry => rcstr!("nodejs/runtime/dev-entry.ts"),
                    },
                )
                .await?,
            )?;

            // Include Node.js HMR client (standalone, doesn't use shared ESM client)
            code.push_code(
                &*embed_static_code(asset_context, rcstr!("nodejs/dev/hmr-client.ts")).await?,
            )?;

            // Include dev-nodejs (HMR initialization and __turbopack_server_hmr_apply__)
            code.push_code(
                &*embed_static_code(asset_context, rcstr!("nodejs/dev/dev-nodejs.ts")).await?,
            )?;
        }
        #[cfg(feature = "test")]
        RuntimeType::Dummy => {
            panic!("Dummy runtime is not supported in Node.js runtime")
        }
    }

    if ty == ChunkGroupType::Evaluated {
        code += "\n}\n";
    }

    Ok(Code::cell(code.build()))
}
