use std::fmt::Display;

use anyhow::{Result, bail};
use bincode::{Decode, Encode};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{NonLocalValue, ResolvedVc};
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    environment::Environment, reference_type::ReferenceType, source::Source,
    source_map::SourceMapGenerationOptions, source_transform::SourceTransforms,
};
use turbopack_css::CssModuleType;
use turbopack_ecmascript::{
    EcmascriptInputTransforms, EcmascriptOptions, bytes_source_transform::BytesSourceTransform,
    content_type_source_transform::ContentTypeSourceTransform,
    json_source_transform::JsonSourceTransform, text_source_transform::TextSourceTransform,
};
use turbopack_wasm::source::WebAssemblySourceType;

use crate::module_options::{CustomModuleType, RuleCondition, match_mode::MatchMode};

#[derive(Debug, Clone, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub struct ModuleRule {
    condition: RuleCondition,
    effects: Vec<ModuleRuleEffect>,
    match_mode: MatchMode,
}

impl ModuleRule {
    /// Creates a new module rule. Will not match internal references.
    pub fn new(mut condition: RuleCondition, effects: Vec<ModuleRuleEffect>) -> Self {
        condition.flatten();
        ModuleRule {
            condition,
            effects,
            match_mode: MatchMode::NonInternal,
        }
    }

    /// Creates a new module rule. Will only match internal references.
    pub fn new_internal(mut condition: RuleCondition, effects: Vec<ModuleRuleEffect>) -> Self {
        condition.flatten();
        ModuleRule {
            condition,
            effects,
            match_mode: MatchMode::Internal,
        }
    }

    /// Creates a new module rule. Will match all references.
    pub fn new_all(mut condition: RuleCondition, effects: Vec<ModuleRuleEffect>) -> Self {
        condition.flatten();
        ModuleRule {
            condition,
            effects,
            match_mode: MatchMode::All,
        }
    }

    pub fn effects(&self) -> impl Iterator<Item = &ModuleRuleEffect> {
        self.effects.iter()
    }

    pub async fn matches(
        &self,
        source: ResolvedVc<Box<dyn Source>>,
        path: &FileSystemPath,
        reference_type: &ReferenceType,
    ) -> Result<bool> {
        Ok(self.match_mode.matches(reference_type)
            && self.condition.matches(source, path, reference_type).await?)
    }
}

#[turbo_tasks::value(shared)]
#[derive(Debug, Clone)]
pub enum ModuleRuleEffect {
    ModuleType(ModuleType),
    /// Allow to extend an existing Ecmascript module rules for the additional
    /// transforms
    ExtendEcmascriptTransforms {
        /// Transforms to run first: transpile TypeScript, decorators, ...
        preprocess: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to execute on standard EcmaScript (plus JSX): styled-jsx, swc plugins, ...
        main: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to run last: JSX, preset-env, scan for imports, ...
        postprocess: ResolvedVc<EcmascriptInputTransforms>,
    },
    SourceTransforms(ResolvedVc<SourceTransforms>),
    Ignore,
}

#[turbo_tasks::value(shared)]
#[derive(Hash, Debug, Clone)]
pub enum ModuleType {
    Ecmascript {
        /// Transforms to run first: transpile TypeScript, decorators, ...
        preprocess: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to execute on standard EcmaScript (plus JSX): styled-jsx, swc plugins, ...
        main: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to run last: JSX, preset-env, scan for imports, ...
        postprocess: ResolvedVc<EcmascriptInputTransforms>,
        options: ResolvedVc<EcmascriptOptions>,
    },
    Typescript {
        /// Transforms to run first: transpile TypeScript, decorators, ...
        preprocess: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to execute on standard EcmaScript (plus JSX): styled-jsx, swc plugins, ...
        main: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to run last: JSX, preset-env, scan for imports, ...
        postprocess: ResolvedVc<EcmascriptInputTransforms>,
        // parse JSX syntax.
        tsx: bool,
        // follow references to imported types.
        analyze_types: bool,
        options: ResolvedVc<EcmascriptOptions>,
    },
    TypescriptDeclaration {
        /// Transforms to run first: transpile TypeScript, decorators, ...
        preprocess: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to execute on standard EcmaScript (plus JSX): styled-jsx, swc plugins, ...
        main: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to run last: JSX, preset-env, scan for imports, ...
        postprocess: ResolvedVc<EcmascriptInputTransforms>,
        options: ResolvedVc<EcmascriptOptions>,
    },
    EcmascriptExtensionless {
        /// Transforms to run first: transpile TypeScript, decorators, ...
        preprocess: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to execute on standard EcmaScript (plus JSX): styled-jsx, swc plugins, ...
        main: ResolvedVc<EcmascriptInputTransforms>,
        /// Transforms to run last: JSX, preset-env, scan for imports, ...
        postprocess: ResolvedVc<EcmascriptInputTransforms>,
        options: ResolvedVc<EcmascriptOptions>,
    },
    Raw,
    NodeAddon,
    CssModule {
        source_map_generation_options: SourceMapGenerationOptions,
    },
    Css {
        ty: CssModuleType,
        source_map_generation_options: SourceMapGenerationOptions,
        environment: Option<ResolvedVc<Environment>>,
        lightningcss_features: turbopack_css::LightningCssFeatureFlags,
        module_css_debuggable_idents: bool,
    },
    StaticUrlJs {
        /// The tag that is passed to ChunkingContext::asset_url
        tag: Option<RcStr>,
    },
    StaticUrlCss {
        /// The tag that is passed to ChunkingContext::asset_url
        tag: Option<RcStr>,
    },
    WebAssembly {
        source_ty: WebAssemblySourceType,
    },
    Custom(ResolvedVc<Box<dyn CustomModuleType>>),
}

impl Display for ModuleType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ModuleType::Ecmascript { .. } => write!(f, "Ecmascript"),
            ModuleType::Typescript { .. } => write!(f, "Typescript"),
            ModuleType::TypescriptDeclaration { .. } => write!(f, "TypescriptDeclaration"),
            ModuleType::EcmascriptExtensionless { .. } => write!(f, "EcmascriptExtensionless"),
            ModuleType::Raw => write!(f, "Raw"),
            ModuleType::NodeAddon => write!(f, "NodeAddon"),
            ModuleType::CssModule { .. } => write!(f, "CssModule"),
            ModuleType::Css { .. } => write!(f, "Css"),
            ModuleType::StaticUrlJs { .. } => write!(f, "StaticUrlJs"),
            ModuleType::StaticUrlCss { .. } => write!(f, "StaticUrlCss"),
            ModuleType::WebAssembly { .. } => write!(f, "WebAssembly"),
            ModuleType::Custom(_) => write!(f, "Custom"),
        }
    }
}

/// User-facing module type names used in configuration.
///
/// This enum represents the semantic module types that users can specify in their config
/// (e.g., next.config.js turbopack rules). Some of these map directly to internal `ModuleType`
/// variants, while others (like `Bytes`) are implemented via source transforms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfiguredModuleType {
    Asset,
    Ecmascript,
    Typescript,
    Css,
    CssModule,
    /// Parses JSON and exports it as an ES module default export.
    /// Implemented as a source transform, not a ModuleType.
    Json,
    Wasm,
    /// An alias of [`ConfiguredModuleType::Text`].
    Raw,
    Node,
    /// Converts any file to an ES module exporting its contents as a Uint8Array.
    /// Implemented as a source transform, not a ModuleType.
    Bytes,
    /// Converts any file to an ES module exporting its contents as a string.
    /// Implemented as a source transform, not a ModuleType.
    ///
    /// `Raw` is an alias of this.
    Text,
}

impl ConfiguredModuleType {
    /// Parse a module type string from user configuration.
    pub fn parse(type_str: &str) -> Result<Self> {
        Ok(match type_str {
            "asset" => ConfiguredModuleType::Asset,
            "ecmascript" => ConfiguredModuleType::Ecmascript,
            "typescript" => ConfiguredModuleType::Typescript,
            "css" => ConfiguredModuleType::Css,
            "css-module" => ConfiguredModuleType::CssModule,
            "json" => ConfiguredModuleType::Json,
            "wasm" => ConfiguredModuleType::Wasm,
            "raw" => ConfiguredModuleType::Raw,
            "node" => ConfiguredModuleType::Node,
            "bytes" => ConfiguredModuleType::Bytes,
            "text" => ConfiguredModuleType::Text,
            _ => bail!(
                "Unknown module type: {type_str:?}. Valid types are: asset, ecmascript, \
                 typescript, css, css-module, json, wasm, raw, node, bytes, text"
            ),
        })
    }

    /// The module type effect to use instead of [`ConfiguredModuleType::into_effect`] when the
    /// module is referenced from a CSS `url()`, or `None` if it's the same for all references.
    ///
    /// A CSS `url()` can only be replaced with the URL of a module that implements `CssEmbed`,
    /// and the asset module used for other references doesn't implement it.
    pub fn css_url_effect(&self) -> Option<ModuleRuleEffect> {
        match self {
            ConfiguredModuleType::Asset => {
                Some(ModuleRuleEffect::ModuleType(ModuleType::StaticUrlCss {
                    tag: None,
                }))
            }
            _ => None,
        }
    }

    /// Returns `true` if `module_type` is the module type this configured type stands for, e.g.
    /// [`ModuleType::Css`] for global CSS and [`ConfiguredModuleType::Css`]. Used to detect a
    /// configured type that the module rules already select, so that requesting it changes
    /// nothing.
    pub fn is_module_type(&self, module_type: &ModuleType) -> bool {
        matches!(
            (self, module_type),
            (ConfiguredModuleType::Asset, ModuleType::StaticUrlJs { .. })
                | (
                    ConfiguredModuleType::Ecmascript,
                    ModuleType::Ecmascript { .. } | ModuleType::EcmascriptExtensionless { .. }
                )
                | (
                    ConfiguredModuleType::Typescript,
                    ModuleType::Typescript { .. }
                )
                | (
                    ConfiguredModuleType::Css,
                    ModuleType::Css {
                        ty: CssModuleType::Default,
                        ..
                    }
                )
                | (
                    ConfiguredModuleType::CssModule,
                    ModuleType::CssModule { .. }
                        | ModuleType::Css {
                            ty: CssModuleType::Module,
                            ..
                        }
                )
                | (
                    ConfiguredModuleType::Wasm,
                    ModuleType::WebAssembly {
                        source_ty: WebAssemblySourceType::Binary,
                    }
                )
                | (ConfiguredModuleType::Node, ModuleType::NodeAddon)
        )
    }

    /// Convert this configured module type into module rule effects.
    ///
    /// Some module types (like `Bytes`) are implemented as source transforms rather than
    /// `ModuleType` variants, allowing them to compose with the standard Ecmascript pipeline.
    pub async fn into_effect(
        self,
        environment: Option<ResolvedVc<Environment>>,
        source_map_generation_options: SourceMapGenerationOptions,
        lightningcss_features: turbopack_css::LightningCssFeatureFlags,
    ) -> Result<ModuleRuleEffect> {
        Ok(match self {
            ConfiguredModuleType::Bytes => {
                // Use source transform instead of ModuleType - the transform produces .mjs
                // which gets picked up by the standard Ecmascript rules
                ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![ResolvedVc::upcast(
                    BytesSourceTransform::new().to_resolved().await?,
                )]))
            }
            // `raw` has always been documented as returning the contents as a string, so it
            // is an alias of `text` rather than a way to get an opaque module.
            ConfiguredModuleType::Text | ConfiguredModuleType::Raw => {
                // Same as `Bytes`: a source transform that produces .mjs, which is then
                // picked up by the standard Ecmascript rules.
                ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![ResolvedVc::upcast(
                    TextSourceTransform::new().to_resolved().await?,
                )]))
            }
            ConfiguredModuleType::Asset => {
                ModuleRuleEffect::ModuleType(ModuleType::StaticUrlJs { tag: None })
            }
            // Set a content type instead of selecting a ModuleType so the source is processed
            // like an ordinary .js/.ts file. Selecting the ModuleType here would end rule
            // processing before framework rules (e.g. the Server Actions transform) could apply.
            ConfiguredModuleType::Ecmascript => {
                ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![ResolvedVc::upcast(
                    ContentTypeSourceTransform::new(rcstr!("text/javascript"))
                        .to_resolved()
                        .await?,
                )]))
            }
            ConfiguredModuleType::Typescript => {
                ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![ResolvedVc::upcast(
                    ContentTypeSourceTransform::new(rcstr!("application/typescript"))
                        .to_resolved()
                        .await?,
                )]))
            }
            ConfiguredModuleType::Css => ModuleRuleEffect::ModuleType(ModuleType::Css {
                ty: CssModuleType::Default,
                source_map_generation_options,
                environment,
                lightningcss_features,
                // This is global CSS, so the CSS Module naming pattern is unused.
                module_css_debuggable_idents: false,
            }),
            ConfiguredModuleType::CssModule => {
                ModuleRuleEffect::ModuleType(ModuleType::CssModule {
                    source_map_generation_options,
                })
            }
            ConfiguredModuleType::Json => {
                ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![ResolvedVc::upcast(
                    // TODO: can we switch this to `new_esm`?
                    JsonSourceTransform::new_cjs().to_resolved().await?,
                )]))
            }
            ConfiguredModuleType::Wasm => ModuleRuleEffect::ModuleType(ModuleType::WebAssembly {
                source_ty: WebAssemblySourceType::Binary,
            }),
            ConfiguredModuleType::Node => ModuleRuleEffect::ModuleType(ModuleType::NodeAddon),
        })
    }
}
