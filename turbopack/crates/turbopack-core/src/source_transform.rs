use anyhow::Result;
use turbo_tasks::{ResolvedVc, Vc};

use crate::{context::AssetContext, emitted_output::EmittedFilesForwardingSource, source::Source};

#[turbo_tasks::value_trait]
pub trait SourceTransform {
    #[turbo_tasks::function]
    fn transform(
        self: Vc<Self>,
        source: Vc<Box<dyn Source>>,
        asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Vc<Box<dyn Source>>;
}

#[turbo_tasks::value(transparent)]
pub struct SourceTransforms(Vec<ResolvedVc<Box<dyn SourceTransform>>>);

#[turbo_tasks::value_impl]
impl SourceTransforms {
    /// Transforms that create an unrelated source keep the files emitted by their input.
    #[turbo_tasks::function]
    pub async fn transform(
        &self,
        source: ResolvedVc<Box<dyn Source>>,
        asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Result<Vc<Box<dyn Source>>> {
        let mut source = source;
        for transform in &self.0 {
            let transformed = transform
                .transform(*source, asset_context)
                .to_resolved()
                .await?;
            source = EmittedFilesForwardingSource::new(*transformed, *source)
                .to_resolved()
                .await?;
        }
        Ok(*source)
    }
}
