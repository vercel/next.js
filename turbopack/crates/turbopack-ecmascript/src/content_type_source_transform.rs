use anyhow::Result;
use turbo_rcstr::RcStr;
use turbo_tasks::Vc;
use turbopack_core::{
    asset::Asset, context::AssetContext, source::Source, source_transform::SourceTransform,
    virtual_source::VirtualSource,
};

/// A source transform that keeps a file's path and content and sets its ident's content type.
///
/// This is used for configured `ecmascript` and `typescript` module types, so that the source is
/// processed by the same content type rules as an ordinary `.js` or `.ts` file, including
/// framework transforms. The path is kept so that the module can still be resolved by its
/// original name (e.g. by the proxy module generated for `"use client"`).
#[turbo_tasks::value]
pub struct ContentTypeSourceTransform {
    content_type: RcStr,
}

#[turbo_tasks::value_impl]
impl ContentTypeSourceTransform {
    #[turbo_tasks::function]
    pub fn new(content_type: RcStr) -> Vc<Self> {
        ContentTypeSourceTransform { content_type }.cell()
    }
}

#[turbo_tasks::value_impl]
impl SourceTransform for ContentTypeSourceTransform {
    #[turbo_tasks::function]
    async fn transform(
        &self,
        source: Vc<Box<dyn Source>>,
        _asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Result<Vc<Box<dyn Source>>> {
        let new_ident = source
            .ident()
            .owned()
            .await?
            .with_content_type(self.content_type.clone())
            .into_vc();
        Ok(Vc::upcast(VirtualSource::new_with_ident(
            new_ident,
            source.content(),
        )))
    }
}
