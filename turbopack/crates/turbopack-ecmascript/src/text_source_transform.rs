use anyhow::{Result, bail};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{File, FileContent};
use turbopack_core::{
    asset::{Asset, AssetContent},
    context::AssetContext,
    emitted_output::source_output_assets,
    ident::AssetIdent,
    output::{OutputAssetsReference, OutputAssetsWithReferenced},
    source::Source,
    source_transform::SourceTransform,
};

use crate::utils::{StringifyJs, inline_source_map_comment};

/// A source transform that converts any file into an ES module that exports
/// the file's content as a default string export.
///
/// This is used for `import text from './file.txt' with { type: 'text' }`.
#[turbo_tasks::value]
pub struct TextSourceTransform;

#[turbo_tasks::value_impl]
impl TextSourceTransform {
    #[turbo_tasks::function]
    pub fn new() -> Vc<Self> {
        TextSourceTransform.cell()
    }
}

#[turbo_tasks::value_impl]
impl SourceTransform for TextSourceTransform {
    #[turbo_tasks::function]
    fn transform(
        &self,
        source: ResolvedVc<Box<dyn Source>>,
        _asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Vc<Box<dyn Source>> {
        Vc::upcast(TextSource { source }.cell())
    }
}

#[turbo_tasks::value]
struct TextSource {
    source: ResolvedVc<Box<dyn Source>>,
}

#[turbo_tasks::value_impl]
impl Source for TextSource {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        Ok(self
            .source
            .ident()
            .owned()
            .await?
            .with_modifier(rcstr!("text"))
            .into_vc())
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        let inner = self.source.description().await?;
        Ok(Vc::cell(format!("text transform of {}", inner).into()))
    }
}

#[turbo_tasks::value_impl]
impl Asset for TextSource {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        let ident = self.source.ident().await?;
        let content = self.source.content().file_content().await?;
        let text = match &*content {
            FileContent::Content(data) => data.content().to_str()?,
            FileContent::NotFound => {
                // This shouldn't happen because the import was already resolved
                bail!("File not found: {:?}", ident.path);
            }
        };

        // Generate ES module with inline source map pointing back to the original file.
        let code = format!(
            "\"use turbopack: no side effects\";\nexport default {};\n{}",
            StringifyJs(&text),
            inline_source_map_comment(&ident.path.path, &text)
        );

        Ok(AssetContent::file(
            FileContent::Content(File::from(code)).cell(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for TextSource {
    #[turbo_tasks::function]
    fn references(&self) -> Vc<OutputAssetsWithReferenced> {
        source_output_assets(*self.source)
    }
}
