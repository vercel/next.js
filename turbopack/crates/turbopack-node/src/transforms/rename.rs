use anyhow::Result;
use turbo_rcstr::RcStr;
use turbo_tasks::Vc;
use turbopack_core::{
    context::AssetContext, ident::is_redundant_rename, renamed_source::RenamedSource,
    source::Source, source_transform::SourceTransform,
};

#[turbo_tasks::value]
pub struct RenameSourceTransform(RcStr);

#[turbo_tasks::value_impl]
impl RenameSourceTransform {
    #[turbo_tasks::function]
    pub fn new(rename_as: RcStr) -> Vc<Self> {
        Self(rename_as).cell()
    }
}

#[turbo_tasks::value_impl]
impl SourceTransform for RenameSourceTransform {
    #[turbo_tasks::function]
    async fn transform(
        &self,
        source: Vc<Box<dyn Source>>,
        _asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Result<Vc<Box<dyn Source>>> {
        let original_ident = source.ident().to_resolved().await?;
        if is_redundant_rename(&self.0, &original_ident.await?.path.path) {
            return Ok(source);
        }

        Ok(Vc::upcast(RenamedSource::new(source, self.0.clone())))
    }
}
