use anyhow::Result;
use async_trait::async_trait;
use next_custom_transforms::transforms::use_worker::{Config, use_worker};
use swc_core::ecma::ast::Program;
use turbo_tasks::Vc;
use turbo_tasks_hash::{encode_hex, hash_xxh3_hash64};
use turbopack::module_options::ModuleRule;
use turbopack_ecmascript::{CustomTransformer, TransformContext, TransformPlugin};

use super::get_ecma_transform_rule;
use crate::next_shared::transforms::EcmascriptTransformStage;

/// Returns a rule which applies the `"use worker"` transform.
///
/// This has to come before the other transforms, which should see neither the directive nor the
/// functions that are moved to the worker.
pub async fn get_next_use_worker_transform_rule(
    mdx_rs: bool,
    is_client: bool,
    is_development: bool,
) -> Result<ModuleRule> {
    Ok(get_ecma_transform_rule(
        next_use_worker_transform_plugin(is_client, is_development)
            .to_resolved()
            .await?,
        mdx_rs,
        EcmascriptTransformStage::Preprocess,
    ))
}

#[turbo_tasks::function]
fn next_use_worker_transform_plugin(is_client: bool, is_development: bool) -> Vc<TransformPlugin> {
    Vc::cell(Box::new(NextUseWorker {
        is_client,
        is_development,
    }) as Box<dyn CustomTransformer + Send + Sync>)
}

#[derive(Debug)]
struct NextUseWorker {
    is_client: bool,
    is_development: bool,
}

#[async_trait]
impl CustomTransformer for NextUseWorker {
    #[tracing::instrument(level = tracing::Level::TRACE, name = "next_use_worker", skip_all)]
    async fn transform(&self, program: &mut Program, ctx: &TransformContext<'_>) -> Result<()> {
        // Nearly no module uses the directive.
        if !ctx.source_text.contains("use worker") {
            return Ok(());
        }

        program.mutate(use_worker(
            Config {
                is_client: self.is_client,
                is_development: self.is_development,
                resource_query: ctx.query_str.to_string(),
            },
            ctx.file_name_str,
            &encode_hex(hash_xxh3_hash64(ctx.source_text)),
            ctx.unresolved_mark,
        ));
        Ok(())
    }
}
