use anyhow::Result;
use bincode::{Decode, Encode};
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{File, FileContent};
use turbopack_core::{
    asset::{Asset, AssetContent},
    emitted_output::source_output_assets,
    ident::AssetIdent,
    output::{OutputAssetsReference, OutputAssetsWithReferenced},
    source::Source,
};

#[turbo_tasks::task_input]
#[derive(PartialOrd, Ord, Eq, PartialEq, Hash, Debug, Copy, Clone, Encode, Decode)]
pub enum WebAssemblySourceType {
    /// Binary WebAssembly files (.wasm).
    Binary,
    /// WebAssembly text format (.wat).
    Text,
}

/// Returns the raw binary WebAssembly source or the assembled version of a text
/// format source.
#[turbo_tasks::value]
#[derive(Clone)]
pub(crate) struct WebAssemblySource {
    /// The `.wasm` or `.wat` source.
    pub(crate) source: ResolvedVc<Box<dyn Source>>,
    source_ty: WebAssemblySourceType,
}

#[turbo_tasks::value_impl]
impl WebAssemblySource {
    #[turbo_tasks::function]
    pub(crate) fn new(
        source: ResolvedVc<Box<dyn Source>>,
        source_ty: WebAssemblySourceType,
    ) -> Vc<Self> {
        Self::cell(WebAssemblySource { source, source_ty })
    }
}

#[turbo_tasks::value_impl]
impl Source for WebAssemblySource {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        Ok(match self.source_ty {
            WebAssemblySourceType::Binary => self.source.ident(),
            WebAssemblySourceType::Text => {
                let ident = self.source.ident().owned().await?;
                let new_path = ident.path.append("_.wasm")?;
                ident.with_path(new_path).into_vc()
            }
        })
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        let inner = self.source.description().await?;
        Ok(Vc::cell(
            format!("WebAssembly transform of {}", inner).into(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Asset for WebAssemblySource {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        let content = match self.source_ty {
            WebAssemblySourceType::Binary => return Ok(self.source.content()),
            WebAssemblySourceType::Text => self.source.content(),
        };

        let content = content.file_content().await?;

        let FileContent::Content(file) = &*content else {
            return Ok(AssetContent::file(FileContent::NotFound.cell()));
        };

        let bytes = file.content().to_bytes();
        let parsed = wat::parse_bytes(&bytes)?;

        Ok(AssetContent::file(
            FileContent::Content(File::from(&*parsed)).cell(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for WebAssemblySource {
    #[turbo_tasks::function]
    fn references(&self) -> Vc<OutputAssetsWithReferenced> {
        source_output_assets(*self.source)
    }
}
