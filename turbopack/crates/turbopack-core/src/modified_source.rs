use anyhow::Result;
use turbo_rcstr::RcStr;
use turbo_tasks::{ReadRef, ResolvedVc, Vc};
use turbo_tasks_fs::FileContent;

use crate::{
    asset::{Asset, AssetContent},
    ident::AssetIdent,
    source::Source,
    source_map::{GenerateSourceMap, SourceMapType},
};

/// A [Source] with the content of another [Source], but with a modifier added to its ident (see
/// [`AssetIdent::with_modifier`]).
///
/// Use it when the same file is processed in a way that produces a different module than the
/// default processing, so the two modules don't share an ident.
#[turbo_tasks::value]
pub struct ModifiedSource {
    source: ResolvedVc<Box<dyn Source>>,
    modifier: RcStr,
}

#[turbo_tasks::value_impl]
impl ModifiedSource {
    #[turbo_tasks::function]
    pub fn new(source: ResolvedVc<Box<dyn Source>>, modifier: RcStr) -> Vc<Self> {
        ModifiedSource { source, modifier }.cell()
    }
}

#[turbo_tasks::value_impl]
impl Source for ModifiedSource {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let ident = self.source.ident().await?;
        Ok(ReadRef::into_owned(ident)
            .with_modifier(self.modifier.clone())
            .into_vc())
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        let inner = self.source.description().await?;
        Ok(Vc::cell(format!("{} ({})", inner, self.modifier).into()))
    }
}

#[turbo_tasks::value_impl]
impl Asset for ModifiedSource {
    #[turbo_tasks::function]
    fn content(&self) -> Vc<AssetContent> {
        self.source.content()
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for ModifiedSource {
    #[turbo_tasks::function]
    fn generate_source_map(&self, ty: SourceMapType) -> Vc<FileContent> {
        match ResolvedVc::try_sidecast::<Box<dyn GenerateSourceMap>>(self.source) {
            Some(source) => source.generate_source_map(ty),
            None => FileContent::NotFound.cell(),
        }
    }
}
