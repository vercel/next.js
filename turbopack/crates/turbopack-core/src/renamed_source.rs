use anyhow::Result;
use turbo_rcstr::RcStr;
use turbo_tasks::{ReadRef, ResolvedVc, Vc};
use turbo_tasks_fs::FileContent;

use crate::{
    asset::{Asset, AssetContent},
    emitted_output::source_output_assets,
    ident::AssetIdent,
    output::{OutputAssetsReference, OutputAssetsWithReferenced},
    source::Source,
    source_map::{GenerateSourceMap, SourceMapType},
};

/// A [Source] with the content of another [Source], but with its ident renamed according to a
/// rename pattern (see [`AssetIdent::rename_as`]), so it is processed as if it had the new file
/// name. Callers should not wrap a source for a pattern that keeps the original name (see
/// [`crate::ident::is_redundant_rename`]): modules created from the wrapper and from the original
/// source would have colliding idents.
#[turbo_tasks::value]
pub struct RenamedSource {
    source: ResolvedVc<Box<dyn Source>>,
    rename_as: RcStr,
}

#[turbo_tasks::value_impl]
impl RenamedSource {
    #[turbo_tasks::function]
    pub fn new(source: ResolvedVc<Box<dyn Source>>, rename_as: RcStr) -> Vc<Self> {
        RenamedSource { source, rename_as }.cell()
    }
}

#[turbo_tasks::value_impl]
impl Source for RenamedSource {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let ident = self.source.ident().await?;
        Ok(ReadRef::into_owned(ident)
            .rename_as(&self.rename_as)
            .into_vc())
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        let inner = self.source.description().await?;
        Ok(Vc::cell(
            format!("{} renamed as {}", inner, self.rename_as).into(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Asset for RenamedSource {
    #[turbo_tasks::function]
    fn content(&self) -> Vc<AssetContent> {
        self.source.content()
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for RenamedSource {
    #[turbo_tasks::function]
    fn generate_source_map(&self, ty: SourceMapType) -> Vc<FileContent> {
        match ResolvedVc::try_sidecast::<Box<dyn GenerateSourceMap>>(self.source) {
            Some(source) => source.generate_source_map(ty),
            None => FileContent::NotFound.cell(),
        }
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for RenamedSource {
    #[turbo_tasks::function]
    fn references(&self) -> Vc<OutputAssetsWithReferenced> {
        source_output_assets(*self.source)
    }
}
