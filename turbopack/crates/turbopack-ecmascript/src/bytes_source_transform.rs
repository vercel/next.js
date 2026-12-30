use std::io::Read;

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
/// the file's content as a default Uint8Array export.
///
/// This is used for `import bytes from './file.bin' with { type: 'bytes' }`.
#[turbo_tasks::value]
pub struct BytesSourceTransform;

#[turbo_tasks::value_impl]
impl BytesSourceTransform {
    #[turbo_tasks::function]
    pub fn new() -> Vc<Self> {
        BytesSourceTransform.cell()
    }
}

#[turbo_tasks::value_impl]
impl SourceTransform for BytesSourceTransform {
    #[turbo_tasks::function]
    fn transform(
        &self,
        source: ResolvedVc<Box<dyn Source>>,
        _asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Vc<Box<dyn Source>> {
        Vc::upcast(BytesSource { source }.cell())
    }
}

#[turbo_tasks::value]
struct BytesSource {
    source: ResolvedVc<Box<dyn Source>>,
}

#[turbo_tasks::value_impl]
impl Source for BytesSource {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        Ok(self
            .source
            .ident()
            .owned()
            .await?
            .with_modifier(rcstr!("bytes"))
            .into_vc())
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        let inner = self.source.description().await?;
        Ok(Vc::cell(format!("bytes transform of {}", inner).into()))
    }
}

#[turbo_tasks::value_impl]
impl Asset for BytesSource {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        let ident = self.source.ident().await?;
        let content = self.source.content().file_content().await?;
        let bytes = match &*content {
            FileContent::Content(data) => {
                data.read().bytes().collect::<std::io::Result<Vec<u8>>>()?
            }
            FileContent::NotFound => {
                bail!("File not found: {:?}", ident.path);
            }
        };

        let encoded = data_encoding::BASE64_NOPAD.encode(&bytes);

        // Generate ES module that decodes base64 to Uint8Array with inline source map.
        let code = format!(
            r#""use turbopack: no side effects";
import {{ base64Decode }} from '@turbopack/base64';
export default base64Decode({});
{}"#,
            StringifyJs(&encoded),
            // For binary files, we use an empty string as sourcesContent since the
            // original content isn't meaningful text.
            inline_source_map_comment(&ident.path.path, "")
        );

        Ok(AssetContent::file(
            FileContent::Content(File::from(code)).cell(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for BytesSource {
    #[turbo_tasks::function]
    fn references(&self) -> Vc<OutputAssetsWithReferenced> {
        source_output_assets(*self.source)
    }
}
