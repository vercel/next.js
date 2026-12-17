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

/// A [Source] with the content of another [Source] that is processed with a module type requested
/// by a `turbopackModuleType` import attribute instead of the module rules.
///
/// Its ident gets a modifier with the requested module type (see [`AssetIdent::with_modifier`]),
/// so the module doesn't share an ident with the module that the module rules create for an
/// import of the same file without the attribute.
#[turbo_tasks::value]
pub struct SourceWithTurbopackModuleType {
    source: ResolvedVc<Box<dyn Source>>,
    module_type: RcStr,
}

#[turbo_tasks::value_impl]
impl SourceWithTurbopackModuleType {
    #[turbo_tasks::function]
    pub fn new(source: ResolvedVc<Box<dyn Source>>, module_type: RcStr) -> Vc<Self> {
        SourceWithTurbopackModuleType {
            source,
            module_type,
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl Source for SourceWithTurbopackModuleType {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let ident = self.source.ident().await?;
        Ok(ReadRef::into_owned(ident)
            .with_modifier(format!("turbopackModuleType {}", self.module_type).into())
            .into_vc())
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        let inner = self.source.description().await?;
        Ok(Vc::cell(
            format!("{} with turbopackModuleType {}", inner, self.module_type).into(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Asset for SourceWithTurbopackModuleType {
    #[turbo_tasks::function]
    fn content(&self) -> Vc<AssetContent> {
        self.source.content()
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for SourceWithTurbopackModuleType {
    #[turbo_tasks::function]
    fn generate_source_map(&self, ty: SourceMapType) -> Vc<FileContent> {
        match ResolvedVc::try_sidecast::<Box<dyn GenerateSourceMap>>(self.source) {
            Some(source) => source.generate_source_map(ty),
            None => FileContent::NotFound.cell(),
        }
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for SourceWithTurbopackModuleType {
    #[turbo_tasks::function]
    fn references(&self) -> Vc<OutputAssetsWithReferenced> {
        source_output_assets(*self.source)
    }
}
