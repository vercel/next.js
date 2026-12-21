use anyhow::Result;
use serde_json::Value as JsonValue;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, ValueToString, Vc};
use turbo_tasks_fs::DirectoryContent;
use turbopack_core::{
    asset::Asset,
    chunk::{ChunkingType, TracedMode},
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    raw_module::RawModule,
    reference::{ModuleReference, ModuleReferences},
    reference_type::CommonJsReferenceSubType,
    resolve::{ModuleResolveResult, ResolveErrorMode, origin::ResolveOrigin, parse::Request},
    source::Source,
};
// TODO remove this
pub use turbopack_resolve::typescript as resolve;
use turbopack_resolve::{
    ecmascript::{apply_cjs_specific_options, cjs_resolve},
    typescript::{read_from_tsconfigs, read_tsconfigs, type_resolve},
};

#[turbo_tasks::value]
pub struct TsConfigModuleAsset {
    pub origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    pub source: ResolvedVc<Box<dyn Source>>,
}

#[turbo_tasks::value_impl]
impl TsConfigModuleAsset {
    #[turbo_tasks::function]
    pub fn new(
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        source: ResolvedVc<Box<dyn Source>>,
    ) -> Vc<Self> {
        Self::cell(TsConfigModuleAsset { origin, source })
    }
}

#[turbo_tasks::value_impl]
impl Module for TsConfigModuleAsset {
    #[turbo_tasks::function]
    fn ident(&self) -> Vc<AssetIdent> {
        self.source.ident()
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<turbopack_core::source::OptionSource> {
        Vc::cell(Some(self.source))
    }

    #[turbo_tasks::function]
    async fn references(&self) -> Result<Vc<ModuleReferences>> {
        let mut references = Vec::new();
        let configs = read_tsconfigs(
            self.source.content().file_content(),
            self.source,
            apply_cjs_specific_options(self.origin.into_trait_ref().await?.resolve_options()),
        )
        .await?;
        references.extend(
            configs[1..]
                .iter()
                .map(async |(_, config_asset)| {
                    Ok(ResolvedVc::upcast(
                        TsExtendsReference::new(**config_asset)
                            .to_resolved()
                            .await?,
                    ))
                })
                .try_join()
                .await?,
        );

        // ts-node options
        {
            let compiler = read_from_tsconfigs(&configs, |json, source| {
                json["ts-node"]["compiler"]
                    .as_str()
                    .map(|s| (source, s.to_string()))
            })
            .await?;
            let compiler = match compiler {
                Some((_, c)) => RcStr::from(c),
                None => rcstr!("typescript"),
            };
            references.push(ResolvedVc::upcast(
                CompilerReference::new(*self.origin, Request::parse(compiler.into()))
                    .to_resolved()
                    .await?,
            ));
            let require = read_from_tsconfigs(&configs, |json, source| {
                if let JsonValue::Array(array) = &json["ts-node"]["require"] {
                    Some(
                        array
                            .iter()
                            .filter_map(|name| name.as_str().map(|s| (source, RcStr::from(s))))
                            .collect::<Vec<_>>(),
                    )
                } else {
                    None
                }
            })
            .await?;
            if let Some(require) = require {
                for (_, request) in require {
                    references.push(ResolvedVc::upcast(
                        TsNodeRequireReference::new(*self.origin, Request::parse(request.into()))
                            .to_resolved()
                            .await?,
                    ));
                }
            }
        }
        // compilerOptions
        {
            let types = read_from_tsconfigs(&configs, |json, source| {
                if let JsonValue::Array(array) = &json["compilerOptions"]["types"] {
                    Some(
                        array
                            .iter()
                            .filter_map(|name| name.as_str().map(|s| (source, RcStr::from(s))))
                            .collect::<Vec<_>>(),
                    )
                } else {
                    None
                }
            })
            .await?;
            let types = if let Some(types) = types {
                types
            } else {
                let mut all_types = Vec::new();
                let mut current = self.source.ident().await?.path.parent();
                loop {
                    // DETERMINISM: Sort each directory's names while preserving ancestor order.
                    if let DirectoryContent::Entries(entries) =
                        &*current.join("node_modules/@types")?.read_dir().await?
                    {
                        let mut names = entries
                            .keys()
                            .filter(|name| !name.starts_with('.'))
                            .cloned()
                            .collect::<Vec<_>>();
                        names.sort_unstable();
                        all_types.extend(names.into_iter().map(|name| (self.source, name)));
                    }
                    let parent = current.parent();
                    if parent == current {
                        break;
                    }
                    current = parent;
                }
                all_types
            };
            for (_, name) in types {
                references.push(ResolvedVc::upcast(
                    TsConfigTypesReference::new(
                        *self.origin,
                        Request::module(
                            name.into(),
                            RcStr::default().into(),
                            RcStr::default(),
                            RcStr::default(),
                        ),
                    )
                    .to_resolved()
                    .await?,
                ));
            }
        }
        Ok(Vc::cell(references))
    }

    #[turbo_tasks::function]
    fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
        ModuleSideEffects::SideEffectful.cell()
    }
}

#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("compiler reference {request}")]
pub struct CompilerReference {
    pub origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    pub request: ResolvedVc<Request>,
}

#[turbo_tasks::value_impl]
impl CompilerReference {
    #[turbo_tasks::function]
    pub fn new(
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        request: ResolvedVc<Request>,
    ) -> Vc<Self> {
        Self::cell(CompilerReference { origin, request })
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for CompilerReference {
    #[turbo_tasks::plain_function]
    fn resolve_reference(&self) -> Vc<ModuleResolveResult> {
        cjs_resolve(
            *self.origin,
            *self.request,
            CommonJsReferenceSubType::Undefined,
            None,
            ResolveErrorMode::Error,
        )
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced {
            mode: TracedMode::Transitive,
        })
    }
}

#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("tsconfig extends {}", self.config.ident())]
pub struct TsExtendsReference {
    pub config: ResolvedVc<Box<dyn Source>>,
}

#[turbo_tasks::value_impl]
impl TsExtendsReference {
    #[turbo_tasks::function]
    pub fn new(config: ResolvedVc<Box<dyn Source>>) -> Vc<Self> {
        Self::cell(TsExtendsReference { config })
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for TsExtendsReference {
    #[turbo_tasks::plain_function]
    async fn resolve_reference(&self) -> Result<Vc<ModuleResolveResult>> {
        Ok(*ModuleResolveResult::module(ResolvedVc::upcast(
            RawModule::new(*self.config).to_resolved().await?,
        )))
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced {
            mode: TracedMode::Transitive,
        })
    }
}

#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("tsconfig tsnode require {request}")]
pub struct TsNodeRequireReference {
    pub origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    pub request: ResolvedVc<Request>,
}

#[turbo_tasks::value_impl]
impl TsNodeRequireReference {
    #[turbo_tasks::function]
    pub fn new(
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        request: ResolvedVc<Request>,
    ) -> Vc<Self> {
        Self::cell(TsNodeRequireReference { origin, request })
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for TsNodeRequireReference {
    #[turbo_tasks::plain_function]
    fn resolve_reference(&self) -> Vc<ModuleResolveResult> {
        cjs_resolve(
            *self.origin,
            *self.request,
            CommonJsReferenceSubType::Undefined,
            None,
            ResolveErrorMode::Error,
        )
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced {
            mode: TracedMode::Transitive,
        })
    }
}

#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("tsconfig types {request}")]
pub struct TsConfigTypesReference {
    pub origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    pub request: ResolvedVc<Request>,
}

#[turbo_tasks::value_impl]
impl TsConfigTypesReference {
    #[turbo_tasks::function]
    pub fn new(
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        request: ResolvedVc<Request>,
    ) -> Vc<Self> {
        Self::cell(TsConfigTypesReference { origin, request })
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for TsConfigTypesReference {
    #[turbo_tasks::plain_function]
    fn resolve_reference(&self) -> Vc<ModuleResolveResult> {
        type_resolve(*self.origin, *self.request)
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced {
            mode: TracedMode::Transitive,
        })
    }
}
