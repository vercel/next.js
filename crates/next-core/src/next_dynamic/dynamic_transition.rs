use anyhow::{Result, bail};
use turbo_tasks::{ResolvedVc, Vc};
use turbopack::{ModuleAssetContext, transition::Transition};
use turbopack_core::{
    context::{AssetContext, ProcessResult},
    reference_type::ReferenceType,
    source::Source,
};
use turbopack_ecmascript::chunk::EcmascriptChunkPlaceable;

use super::NextDynamicEntryModule;

/// This transition is used to create the marker asset for a next/dynamic
/// import in the current context.
///
/// This will get picked up during module processing and will be used to
/// create the dynamic entry, and the dynamic manifest entry.
#[turbo_tasks::value]
pub struct NextDynamicTransition;

#[turbo_tasks::value_impl]
impl NextDynamicTransition {
    /// Create a transition that only add a marker `NextDynamicEntryModule`.
    #[turbo_tasks::function]
    pub fn new_marker() -> Vc<Self> {
        NextDynamicTransition.cell()
    }
}

#[turbo_tasks::value_impl]
impl Transition for NextDynamicTransition {
    #[turbo_tasks::function]
    async fn process(
        self: Vc<Self>,
        source: Vc<Box<dyn Source>>,
        module_asset_context: Vc<ModuleAssetContext>,
        _reference_type: ReferenceType,
    ) -> Result<Vc<ProcessResult>> {
        let module = self
            .process_context(module_asset_context)
            .process(source, ReferenceType::Undefined);
        wrap_in_dynamic_entry(module).await
    }
}

/// Like [`NextDynamicTransition`], but applies `client_transition` (i.e. to the client context)
/// to the module. The request is also resolved in that transition's context, so the marker
/// points to the same module the browser loads (e.g. respecting the `browser` condition or
/// field).
#[turbo_tasks::value]
pub struct NextDynamicClientTransition {
    client_transition: ResolvedVc<Box<dyn Transition>>,
}

#[turbo_tasks::value_impl]
impl NextDynamicClientTransition {
    /// Create a transition that applies `client_transition` and adds a marker
    /// `NextDynamicEntryModule`.
    #[turbo_tasks::function]
    pub fn new(client_transition: ResolvedVc<Box<dyn Transition>>) -> Vc<Self> {
        NextDynamicClientTransition { client_transition }.cell()
    }
}

#[turbo_tasks::value_impl]
impl Transition for NextDynamicClientTransition {
    /// `ModuleAssetContext::resolve_options` resolves the request with the context returned
    /// here, so delegate to the client transition.
    #[turbo_tasks::function]
    fn process_context(
        &self,
        module_asset_context: Vc<ModuleAssetContext>,
    ) -> Vc<ModuleAssetContext> {
        self.client_transition.process_context(module_asset_context)
    }

    #[turbo_tasks::function]
    async fn process(
        &self,
        source: Vc<Box<dyn Source>>,
        module_asset_context: Vc<ModuleAssetContext>,
        _reference_type: ReferenceType,
    ) -> Result<Vc<ProcessResult>> {
        let module =
            self.client_transition
                .process(source, module_asset_context, ReferenceType::Undefined);
        wrap_in_dynamic_entry(module).await
    }
}

async fn wrap_in_dynamic_entry(module: Vc<ProcessResult>) -> Result<Vc<ProcessResult>> {
    Ok(match &*module.try_into_module().await? {
        Some(client_module) => {
            let Some(client_module) =
                ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(*client_module)
            else {
                bail!("not an ecmascript client_module");
            };

            ProcessResult::Module(ResolvedVc::upcast(
                NextDynamicEntryModule::new(*client_module)
                    .to_resolved()
                    .await?,
            ))
        }
        None => ProcessResult::Ignore,
    }
    .cell())
}
