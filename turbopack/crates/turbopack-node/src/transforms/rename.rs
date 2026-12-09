use anyhow::Result;
use turbo_rcstr::RcStr;
use turbo_tasks::{ReadRef, ResolvedVc, Vc};
use turbo_tasks_fs::FileContent;
use turbopack_core::{
    asset::{Asset, AssetContent},
    context::AssetContext,
    ident::{AssetIdent, is_redundant_rename},
    source::Source,
    source_map::{GenerateSourceMap, SourceMapType},
    source_transform::SourceTransform,
};

async fn renamed_ident(ident_vc: Vc<AssetIdent>, rename_as: &str) -> Result<Vc<AssetIdent>> {
    let ident = ident_vc.await?;
    if is_redundant_rename(rename_as, &ident.path.path) {
        return Ok(ident_vc);
    }
    Ok(ReadRef::into_owned(ident).rename_as(rename_as).into_vc())
}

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
        source: ResolvedVc<Box<dyn Source>>,
        _asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Result<Vc<Box<dyn Source>>> {
        let original_ident = source.ident().to_resolved().await?;
        let ident = renamed_ident(*original_ident, &self.0)
            .await?
            .to_resolved()
            .await?;
        if ident == original_ident {
            return Ok(*source);
        }
        Ok(Vc::upcast(RenamedSource { source, ident }.cell()))
    }
}

#[turbo_tasks::value]
struct RenamedSource {
    source: ResolvedVc<Box<dyn Source>>,
    ident: ResolvedVc<AssetIdent>,
}

#[turbo_tasks::value_impl]
impl Source for RenamedSource {
    #[turbo_tasks::function]
    fn ident(&self) -> Vc<AssetIdent> {
        *self.ident
    }

    #[turbo_tasks::function]
    fn description(&self) -> Vc<RcStr> {
        self.source.description()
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
