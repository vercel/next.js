use anyhow::Result;
use turbo_tasks::{ResolvedVc, Vc};
use turbopack::{ModuleAssetContext, transition::Transition};
use turbopack_core::{context::ProcessResult, reference_type::ReferenceType, source::Source};
use turbopack_css::chunk::CssChunkPlaceable;

use crate::next_client_reference::css_client_reference::css_client_reference_module::CssClientReferenceModule;

#[turbo_tasks::value(shared)]
pub struct NextCssClientReferenceTransition {
    client_transition: ResolvedVc<Box<dyn Transition>>,
}

#[turbo_tasks::value_impl]
impl NextCssClientReferenceTransition {
    #[turbo_tasks::function]
    pub fn new(client_transition: ResolvedVc<Box<dyn Transition>>) -> Vc<Self> {
        NextCssClientReferenceTransition { client_transition }.cell()
    }
}

#[turbo_tasks::value_impl]
impl Transition for NextCssClientReferenceTransition {
    #[turbo_tasks::function]
    async fn process(
        self: Vc<Self>,
        source: Vc<Box<dyn Source>>,
        rsc_module_asset_context: Vc<ModuleAssetContext>,
        reference_type: ReferenceType,
    ) -> Result<Vc<ProcessResult>> {
        let module = self.await?.client_transition.process(
            source,
            rsc_module_asset_context,
            reference_type.clone(),
        );

        let ProcessResult::Module(module) = *module.await? else {
            return Ok(ProcessResult::Ignore.cell());
        };

        let Some(client_module) = ResolvedVc::try_sidecast::<Box<dyn CssChunkPlaceable>>(module)
        else {
            // A `turbopack.rules` entry can turn a `.css` file into something that isn't CSS, e.g.
            // `type: 'asset'`. Process it like any other import from a Server Component.
            return rsc_module_asset_context
                .process_default(source.to_resolved().await?, reference_type)
                .await;
        };

        Ok(ProcessResult::Module(ResolvedVc::upcast(
            CssClientReferenceModule::new(*client_module)
                .to_resolved()
                .await?,
        ))
        .cell())
    }
}
