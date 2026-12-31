// Needed for swc visit_ macros
#![allow(non_local_definitions)]
#![feature(deref_patterns)]
#![feature(min_specialization)]
#![feature(iter_intersperse)]
#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![recursion_limit = "256"]

pub mod analyzer;
pub mod annotations;
pub mod ast_path_trie;
pub mod async_chunk;
pub mod bytes_source_transform;
pub mod chunk;
pub mod chunk_list;
pub mod code_gen;
mod collect_module;
mod directive;
pub mod embed_js;
pub mod emit_options;
mod errors;
pub mod hmr;
pub mod json_source_transform;
pub mod magic_identifier;
pub mod manifest;
mod merged_module;
pub mod minify;
pub mod module_canonicalization;
pub mod module_fragments;
pub mod parse;
mod path_visitor;
pub mod references;
pub mod rename;
pub mod runtime_functions;
pub mod side_effect_optimization;
pub mod single_file_ecmascript_output;
pub mod source_map;
pub(crate) mod static_code;
mod swc_comments;
pub mod text;
pub mod text_source_transform;
pub mod transform;
pub mod typescript;
pub mod utils;
pub mod webpack;
pub mod worker_chunk;

use std::{
    collections::hash_map::Entry,
    fmt::{Debug, Display, Formatter},
    mem::take,
    ops::Deref,
    sync::{Arc, Mutex},
};

use anyhow::{Context, Result, anyhow, bail};
use bincode::{Decode, Encode};
use either::Either;
use itertools::Itertools;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Deserialize;
use smallvec::SmallVec;
use swc_core::{
    atoms::Atom,
    common::{
        BytePos, DUMMY_SP, FileName, GLOBALS, Globals, Loc, Mark, SourceFile, SourceMap,
        SourceMapper, Span, SpanSnippetError, Spanned, SyntaxContext,
        comments::{Comment, CommentKind, Comments},
        source_map::{FileLinesResult, Files, PURE_SP, SourceMapLookupError},
        util::take::Take,
    },
    ecma::{
        ast::{
            self, CallExpr, Callee, ComputedPropName, Decl, EmptyStmt, Expr, ExprStmt, Id, Ident,
            KeyValuePatProp, Lit, MemberExpr, MemberProp, ModuleItem, ObjectPat, ObjectPatProp,
            Pat, Program, PropName, Script, SourceMapperExt, Stmt, Str, VarDecl, VarDeclKind,
            VarDeclarator,
        },
        codegen::{Emitter, text_writer::JsWriter},
        utils::StmtLikeInjector,
        visit::{VisitMut, VisitMutWith, VisitMutWithAstPath, VisitWith},
    },
    quote,
};
use tracing::{Instrument, Level, instrument};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    FxDashMap, FxIndexMap, InteriorMutator, NonLocalValue, OrderedAutoMap, ReadRef, ResolvedVc,
    TryJoinIterExt, Upcast, ValueToString, Vc, get_interior_mutator, parking_lot_mutex_bincode,
    turbofmt,
};
use turbo_tasks_fs::{FileJsonContent, FileSystemPath, glob::Glob, rope::Rope};
use turbopack_core::{
    chunk::{
        AsyncModuleInfo, ChunkItem, ChunkableModule, ChunkingContext, EvaluatableAsset,
        Mergeability, MergeableModule, MergeableModuleExposure, MergeableModules,
        MergeableModulesExposed, ModuleChunkItemIdExt, ModuleId,
    },
    compile_time_info::CompileTimeInfo,
    context::AssetContext,
    emitted_output::source_output_assets,
    ident::AssetIdent,
    module::{ExportBindings, Module, ModuleSideEffects},
    module_graph::ModuleGraph,
    output::OutputAssetsWithReferenced,
    reference::ModuleReferences,
    reference_type::InnerAssets,
    resolve::{FindContextFileResult, find_context_file, origin::ResolveOrigin, package_json},
    source::Source,
    source_map::{
        GenerateSourceMap, SourceMapGenerationOptions, SourceMapType, SourceMaps,
        structured::StructuredSourceMap,
    },
};

use crate::{
    analyzer::{
        graph::EvalContext, imports::ExportRegistrationMode,
        side_effects::compute_module_evaluation_side_effects,
    },
    ast_path_trie::AstPathTrie,
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptExports,
        ecmascript_chunk_item,
        placeable::{SideEffectsDeclaration, get_side_effect_free_declaration},
    },
    code_gen::{
        CodeGeneration, CodeGenerationHoistedStmt, CodeGens, HoistedStmtKey, ModifiableAst,
    },
    directive::parse_module_turbopack_directives,
    emit_options::EcmascriptEmitOptions,
    magic_identifier::MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM,
    merged_module::MergedEcmascriptModule,
    parse::{IdentCollector, ParseResult, generate_js_source_map, parse},
    path_visitor::{ApplyVisitors, Visitors},
    references::{
        analyze_ecmascript_module,
        async_module::OptionAsyncModule,
        esm::{
            UrlRewriteBehavior,
            base::{EsmAssetReference, EsmAssetReferences},
            export,
            export::esm_export_bindings,
        },
        exports::{compute_ecmascript_module_exports, find_export_value_statement},
    },
    side_effect_optimization::reference::EcmascriptModulePartReference,
    swc_comments::{CowComments, ImmutableComments, ReadOnlyComments},
    transform::{remove_directives, remove_shebang},
    utils::module_id_to_lit,
};
pub use crate::{
    references::{AnalyzeEcmascriptModuleResult, TURBOPACK_HELPER},
    static_code::StaticEcmascriptCode,
    swc_comments::{MutableComments, swc_comments_to_single_threaded},
    transform::{
        CustomTransformer, EcmascriptInputTransform, EcmascriptInputTransforms, TransformContext,
        TransformPlugin,
    },
};

#[turbo_tasks::task_input]
#[derive(Eq, PartialEq, Hash, Debug, Clone, Copy, Default, Deserialize, Encode, Decode)]
pub enum SpecifiedModuleType {
    #[default]
    Automatic,
    CommonJs,
    EcmaScript,
}

#[turbo_tasks::task_input]
#[derive(PartialOrd, Ord, PartialEq, Eq, Hash, Debug, Clone, Copy, Deserialize, Encode, Decode)]
pub struct AnalyzeMode {
    /// Whether code generation will be performed after analyzing.
    pub is_codegen: bool,
    /// Whether references to external files should be traced.
    pub trace_file_references: bool,
}

impl Default for AnalyzeMode {
    fn default() -> Self {
        Self::code_generation()
    }
}

impl AnalyzeMode {
    pub const fn code_generation() -> Self {
        Self {
            is_codegen: true,
            trace_file_references: false,
        }
    }

    pub const fn code_generation_and_tracing() -> Self {
        Self {
            is_codegen: true,
            trace_file_references: true,
        }
    }

    pub const fn tracing_import_only() -> Self {
        Self {
            is_codegen: false,
            trace_file_references: false,
        }
    }

    pub const fn tracing() -> Self {
        Self {
            is_codegen: false,
            trace_file_references: true,
        }
    }
}

/// The constant to replace `typeof window` with.
#[turbo_tasks::task_input]
#[derive(Copy, Clone, PartialEq, Eq, Debug, Hash, Encode, Decode)]
pub enum TypeofWindow {
    Object,
    Undefined,
}

#[turbo_tasks::value(shared)]
#[derive(Debug, Default, Copy, Clone)]
pub struct EcmascriptOptions {
    /// Whether re-exports are followed for tree shaking.
    pub follow_reexports: bool,
    /// Whether module fragments tree shaking is enabled.
    pub module_fragments_enabled: bool,
    /// module is forced to a specific type (happens e. g. for .cjs and .mjs)
    pub specified_module_type: SpecifiedModuleType,
    /// Determines how to treat `new URL(...)` rewrites.
    /// This allows to construct url depends on the different building context,
    /// e.g. SSR, CSR, or Node.js.
    pub url_rewrite_behavior: Option<UrlRewriteBehavior>,
    /// External imports should used `__turbopack_import__` instead of
    /// `__turbopack_require__` and become async module references.
    pub import_externals: bool,
    /// Ignore very dynamic requests which doesn't have any static known part.
    /// If false, they will reference the whole directory. If true, they won't
    /// reference anything and lead to an runtime error instead.
    pub ignore_dynamic_requests: bool,
    /// Source map variants generated for this module. Full maps also read input source maps.
    pub source_map_generation_options: SourceMapGenerationOptions,
    /// If true, it stores the last successful parse result in state and keeps using it when
    /// parsing fails. This is useful to keep the module graph structure intact when syntax errors
    /// are temporarily introduced.
    pub keep_last_successful_parse: bool,
    /// Whether the modules in this context are never chunked/codegen-ed, but only used for
    /// tracing.
    pub analyze_mode: AnalyzeMode,
    // TODO this should just be handled via CompileTimeInfo FreeVarReferences, but then it
    // (currently) wouldn't be possible to have different replacement values in user code vs
    // node_modules.
    /// Whether to replace `typeof window` with some constant value.
    pub enable_typeof_window_inlining: Option<TypeofWindow>,
    /// Whether to allow accessing exports info via `__webpack_exports_info__`.
    pub enable_exports_info_inlining: bool,

    pub inline_helpers: bool,
    /// Whether to infer side effect free modules via local analysis. Defaults to true.
    pub infer_module_side_effects: bool,
    /// Whether to tree shake unused exports from static CommonJS modules. Defaults to false.
    pub cjs_tree_shaking: bool,
    /// Whether to shorten ("mangle") the export names this module exposes to other modules, to
    /// reduce output size. Defaults to false. See
    /// `references::esm::mangle::mangled_export_names`.
    pub mangle_export_names: bool,
    /// Whether to materialize public namespaces with a facade so local export keys can still be
    /// mangled when the namespace escapes. Defaults to false and requires `mangle_export_names`.
    pub mangle_via_materialized_namespace_object: bool,
    /// Whether to scope hoist static CommonJS modules. Defaults to false.
    pub cjs_scope_hoisting: bool,
    /// Whether to enable cross-module constant inlining. Defaults to false.
    pub cross_module_constants: bool,
    /// Whether dynamic import targets are compiled after their runtime proxy is activated.
    pub lazy_compilation: bool,
}

#[turbo_tasks::value(task_input)]
#[derive(Hash, Debug, Copy, Clone)]
pub enum EcmascriptModuleAssetType {
    /// Module with EcmaScript code
    Ecmascript,
    /// Module with (presumed) EcmaScript code, but it was extensionless
    EcmascriptExtensionless,
    /// Module with TypeScript code without types
    Typescript {
        // parse JSX syntax.
        tsx: bool,
        // follow references to imported types.
        analyze_types: bool,
    },
    /// Module with TypeScript declaration code
    TypescriptDeclaration,
}

impl Display for EcmascriptModuleAssetType {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            EcmascriptModuleAssetType::Ecmascript => write!(f, "ecmascript"),
            EcmascriptModuleAssetType::EcmascriptExtensionless => {
                write!(f, "ecmascript extensionless")
            }
            EcmascriptModuleAssetType::Typescript { tsx, analyze_types } => {
                write!(f, "typescript")?;
                if *tsx {
                    write!(f, " with JSX")?;
                }
                if *analyze_types {
                    write!(f, " with types")?;
                }
                Ok(())
            }
            EcmascriptModuleAssetType::TypescriptDeclaration => write!(f, "typescript declaration"),
        }
    }
}

#[derive(Clone)]
pub struct EcmascriptModuleAssetBuilder {
    source: ResolvedVc<Box<dyn Source>>,
    asset_context: ResolvedVc<Box<dyn AssetContext>>,
    ty: EcmascriptModuleAssetType,
    transforms: ResolvedVc<EcmascriptInputTransforms>,
    options: ResolvedVc<EcmascriptOptions>,
    compile_time_info: ResolvedVc<CompileTimeInfo>,
    side_effect_free_packages: Option<ResolvedVc<Glob>>,
    inner_assets: Option<ResolvedVc<InnerAssets>>,
}

impl EcmascriptModuleAssetBuilder {
    pub fn with_inner_assets(mut self, inner_assets: ResolvedVc<InnerAssets>) -> Self {
        self.inner_assets = Some(inner_assets);
        self
    }

    pub fn with_type(mut self, ty: EcmascriptModuleAssetType) -> Self {
        self.ty = ty;
        self
    }

    pub fn build(self) -> Vc<EcmascriptModuleAsset> {
        if let Some(inner_assets) = self.inner_assets {
            EcmascriptModuleAsset::new_with_inner_assets(
                *self.source,
                *self.asset_context,
                self.ty,
                *self.transforms,
                *self.options,
                *self.compile_time_info,
                self.side_effect_free_packages.map(|g| *g),
                *inner_assets,
            )
        } else {
            EcmascriptModuleAsset::new(
                *self.source,
                *self.asset_context,
                self.ty,
                *self.transforms,
                *self.options,
                *self.compile_time_info,
                self.side_effect_free_packages.map(|g| *g),
            )
        }
    }
}

/// Stores the raw bytes of the last successfully parsed version of a module.
///
/// Cached as a turbo-tasks cell inside `failsafe_parse`: the always-equal
/// `PartialEq` impl means that re-running the task does not replace the cell,
/// so the interior `Mutex<Option<Rope>>` (and its stored rope) survive across
/// task executions. An `InteriorMutator` keeps the persistence layer
/// in sync with the in-memory mutation.
#[turbo_tasks::value(eq = "manual")]
struct LastSuccessfulSource {
    #[bincode(with = "parking_lot_mutex_bincode")]
    #[turbo_tasks(debug_ignore)]
    source: parking_lot::Mutex<Option<Rope>>,
    /// Every change to `source` goes through this, so that the serialized task
    /// state is written back to the persistence layer.
    #[turbo_tasks(debug_ignore)]
    interior_mutator: InteriorMutator,
}

impl LastSuccessfulSource {
    fn get(&self) -> Option<Rope> {
        self.source.lock().clone()
    }

    fn set(&self, rope: Rope) {
        // Hand the replaced rope out of `mutate` so it is dropped afterwards.
        let _old = self
            .interior_mutator
            .mutate(|| self.source.lock().replace(rope));
    }

    fn clear(&self) {
        let _old = self.interior_mutator.mutate(|| self.source.lock().take());
    }
}

impl Default for LastSuccessfulSource {
    fn default() -> Self {
        Self {
            source: parking_lot::Mutex::new(None),
            interior_mutator: get_interior_mutator(),
        }
    }
}

impl std::fmt::Debug for LastSuccessfulSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("LastSuccessfulSource")
    }
}

// Always-equal so that re-celling a freshly constructed `LastSuccessfulSource`
// does not overwrite the existing cell — the interior `Mutex` holds the
// cross-execution state and must survive task re-runs.
impl PartialEq for LastSuccessfulSource {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Eq for LastSuccessfulSource {}

// No-op hash to uphold the `Hash` / `Eq` contract (equal values must hash
// identically). The interior `Mutex` content is not part of the cache identity.
impl std::hash::Hash for LastSuccessfulSource {
    fn hash<H: std::hash::Hasher>(&self, _state: &mut H) {}
}

#[turbo_tasks::value]
#[derive(Debug)]
pub struct EcmascriptModuleAsset {
    pub source: ResolvedVc<Box<dyn Source>>,
    pub asset_context: ResolvedVc<Box<dyn AssetContext>>,
    pub ty: EcmascriptModuleAssetType,
    pub transforms: ResolvedVc<EcmascriptInputTransforms>,
    pub options: ResolvedVc<EcmascriptOptions>,
    pub compile_time_info: ResolvedVc<CompileTimeInfo>,
    pub side_effect_free_packages: Option<ResolvedVc<Glob>>,
    pub inner_assets: Option<ResolvedVc<InnerAssets>>,
    /// The path of `source`, precomputed so that `ResolveOrigin::origin_path` is synchronous.
    origin_path: FileSystemPath,
}

#[turbo_tasks::value_trait]
pub trait EcmascriptParsable {
    #[turbo_tasks::function]
    fn failsafe_parse(self: Vc<Self>) -> Vc<ParseResult>;
}

#[turbo_tasks::value(shared)]
#[derive(Default, Debug)]
pub struct EnvVarInfo {
    /// List of environment variables accessed at runtime (not inlined) in the module.
    pub runtime: OrderedAutoMap<RcStr, EnvVarAccessMode>,
    /// Set if the module potentially references all environment variables (because of a
    /// non-statically analyzable `process.env` access, e.g. `process.env[key]` or passing
    /// `process.env` to a function).
    pub runtime_all: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub enum EnvVarAccessMode {
    /// The value is read.
    Read,
    /// Only the existence of the variable is checked, we only care about unset vs falsy vs truthy.
    Existence,
}

#[turbo_tasks::value_impl]
impl EnvVarInfo {
    #[turbo_tasks::function]
    pub fn empty() -> Vc<Self> {
        Self::default().cell()
    }
}

#[turbo_tasks::value_trait]
pub trait EcmascriptAnalyzable: Module {
    #[turbo_tasks::function]
    fn analyze(self: Vc<Self>) -> Vc<AnalyzeEcmascriptModuleResult>;

    #[turbo_tasks::function]
    fn env_var_info(self: Vc<Self>) -> Vc<EnvVarInfo>;

    /// Generates module contents without an analysis pass. This is useful for
    /// transforming code that is not a module, e.g. runtime code.
    #[turbo_tasks::function]
    async fn module_content_without_analysis(self: Vc<Self>)
    -> Result<Vc<EcmascriptModuleContent>>;

    #[turbo_tasks::function]
    async fn module_content_options(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
    ) -> Result<Vc<EcmascriptModuleContentOptions>>;
}

pub trait EcmascriptAnalyzableExt {
    fn module_content(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
    ) -> Vc<EcmascriptModuleContent>;
}

impl<T> EcmascriptAnalyzableExt for T
where
    T: EcmascriptAnalyzable + Upcast<Box<dyn EcmascriptAnalyzable>>,
{
    fn module_content(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
    ) -> Vc<EcmascriptModuleContent> {
        let analyzable = Vc::upcast_non_strict::<Box<dyn EcmascriptAnalyzable>>(self);
        let own_options = analyzable.module_content_options(chunking_context, async_module_info);
        EcmascriptModuleContent::new(own_options)
    }
}

impl EcmascriptModuleAsset {
    pub fn builder(
        source: ResolvedVc<Box<dyn Source>>,
        asset_context: ResolvedVc<Box<dyn AssetContext>>,
        transforms: ResolvedVc<EcmascriptInputTransforms>,
        options: ResolvedVc<EcmascriptOptions>,
        compile_time_info: ResolvedVc<CompileTimeInfo>,
        side_effect_free_packages: Option<ResolvedVc<Glob>>,
    ) -> EcmascriptModuleAssetBuilder {
        EcmascriptModuleAssetBuilder {
            source,
            asset_context,
            ty: EcmascriptModuleAssetType::Ecmascript,
            transforms,
            options,
            compile_time_info,
            side_effect_free_packages,
            inner_assets: None,
        }
    }
}

#[turbo_tasks::value]
#[derive(Clone)]
pub(crate) struct ModuleTypeResult {
    pub module_type: SpecifiedModuleType,
    pub referenced_package_json: Option<FileSystemPath>,
}

#[turbo_tasks::value_impl]
impl ModuleTypeResult {
    #[turbo_tasks::function]
    fn new(module_type: SpecifiedModuleType) -> Vc<Self> {
        Self::cell(ModuleTypeResult {
            module_type,
            referenced_package_json: None,
        })
    }

    #[turbo_tasks::function]
    fn new_with_package_json(
        module_type: SpecifiedModuleType,
        package_json: FileSystemPath,
    ) -> Vc<Self> {
        Self::cell(ModuleTypeResult {
            module_type,
            referenced_package_json: Some(package_json),
        })
    }
}

impl EcmascriptModuleAsset {
    /// Attempts to re-parse the module from the last known-good file bytes.
    ///
    /// Returns `None` if no saved source is available or if any step fails, in
    /// which case the caller should fall back to the current (broken) result.
    /// On failure the cached source is cleared so we don't keep retrying it.
    async fn try_parse_last_successful_source(
        &self,
        last_successful_source: &LastSuccessfulSource,
    ) -> Option<Vc<ParseResult>> {
        let rope = last_successful_source.get()?;
        let result: Result<Vc<ParseResult>> = async {
            let node_env = self
                .compile_time_info
                .await?
                .defines
                .read_process_env(rcstr!("NODE_ENV"))
                .owned()
                .await?
                .unwrap_or_else(|| rcstr!("development"));
            crate::parse::parse_from_rope(rope, self.source, self.ty, self.transforms, node_env)
                .await
        }
        .await;
        match result {
            Ok(result) => Some(result),
            Err(_) => {
                // A failure is very unexpected, but we don't want to keep bad bytes around
                last_successful_source.clear();
                None
            }
        }
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptParsable for EcmascriptModuleAsset {
    #[turbo_tasks::function]
    async fn failsafe_parse(&self) -> Result<Vc<ParseResult>> {
        let real_result = self.parse().await?;
        if self.options.await?.keep_last_successful_parse {
            let real_result_value = real_result.await?;
            // The cell stored here survives re-runs of this task because
            // `LastSuccessfulSource`'s `PartialEq` is always-equal: the
            // compare-and-update path preserves the existing cell (and its
            // interior `Mutex<Option<Rope>>`) whenever this function is
            // re-executed.
            let last_successful_source = LastSuccessfulSource::default().cell().await?;
            if let ParseResult::Ok { program_source, .. } = &*real_result_value {
                // Store the bytes that `parse()` actually saw as the
                // last-known-good source.
                last_successful_source.set(program_source.clone());
                Ok(real_result)
            } else {
                Ok(self
                    .try_parse_last_successful_source(&last_successful_source)
                    .await
                    .unwrap_or(real_result))
            }
        } else {
            Ok(real_result)
        }
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptAnalyzable for EcmascriptModuleAsset {
    #[turbo_tasks::function]
    fn analyze(self: Vc<Self>) -> Vc<AnalyzeEcmascriptModuleResult> {
        analyze_ecmascript_module(self, None)
    }

    #[turbo_tasks::function]
    async fn env_var_info(self: Vc<Self>) -> Result<Vc<EnvVarInfo>> {
        Ok(self.analyze().await?.env_var_info())
    }

    /// Generates module contents without an analysis pass. This is useful for
    /// transforming code that is not a module, e.g. runtime code.
    #[turbo_tasks::function]
    async fn module_content_without_analysis(
        self: Vc<Self>,
    ) -> Result<Vc<EcmascriptModuleContent>> {
        let this = self.await?;

        let parsed = this.parse().await?;

        Ok(EcmascriptModuleContent::new_without_analysis(
            parsed,
            self.ident(),
            this.options.await?.specified_module_type,
            this.options.await?.source_map_generation_options,
        ))
    }

    #[turbo_tasks::function]
    async fn module_content_options(
        self: ResolvedVc<Self>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        async_module_info: Option<ResolvedVc<AsyncModuleInfo>>,
    ) -> Result<Vc<EcmascriptModuleContentOptions>> {
        let parsed = self.await?.parse().await?.to_resolved().await?;

        let analyze = self.analyze();
        let analyze_ref = analyze.await?;

        let module_type_result = self.determine_module_type().await?;
        let source_map_generation_options =
            self.await?.options.await?.source_map_generation_options;

        Ok(EcmascriptModuleContentOptions {
            parsed: Some(parsed),
            module: ResolvedVc::upcast(self),
            specified_module_type: module_type_result.module_type,
            chunking_context,
            references: analyze.references().to_resolved().await?,
            esm_references: Some(analyze_ref.esm_references),
            part_references: vec![],
            code_generation: analyze_ref.code_generation,
            async_module: analyze_ref.async_module,
            source_map_generation_options,
            original_source_map: analyze_ref.source_map,
            exports: self.get_exports().to_resolved().await?,
            // Derived from this module's own `ImportMap` during code generation.
            export_registration_mode: None,
            async_module_info,
        }
        .cell())
    }
}

#[turbo_tasks::function]
async fn determine_module_type_for_directory(
    context_path: FileSystemPath,
) -> Result<Vc<ModuleTypeResult>> {
    let find_package_json =
        find_context_file(context_path, *package_json().to_resolved().await?, false).await?;
    let FindContextFileResult::Found(package_json, _) = &*find_package_json else {
        return Ok(ModuleTypeResult::new(SpecifiedModuleType::Automatic));
    };

    // analysis.add_reference(PackageJsonReference::new(package_json));
    if let FileJsonContent::Content(content) = &*package_json.read_json().await?
        && let Some(r#type) = content.get("type")
    {
        return Ok(ModuleTypeResult::new_with_package_json(
            match r#type.as_str() {
                Some("module") => SpecifiedModuleType::EcmaScript,
                Some("commonjs") => SpecifiedModuleType::CommonJs,
                _ => SpecifiedModuleType::Automatic,
            },
            package_json.clone(),
        ));
    }

    Ok(ModuleTypeResult::new_with_package_json(
        SpecifiedModuleType::Automatic,
        package_json.clone(),
    ))
}

#[turbo_tasks::value_impl]
impl EcmascriptModuleAsset {
    #[turbo_tasks::function]
    async fn new(
        source: ResolvedVc<Box<dyn Source>>,
        asset_context: ResolvedVc<Box<dyn AssetContext>>,
        ty: EcmascriptModuleAssetType,
        transforms: ResolvedVc<EcmascriptInputTransforms>,
        options: ResolvedVc<EcmascriptOptions>,
        compile_time_info: ResolvedVc<CompileTimeInfo>,
        side_effect_free_packages: Option<ResolvedVc<Glob>>,
    ) -> Result<Vc<Self>> {
        Ok(Self::cell(EcmascriptModuleAsset {
            origin_path: source.ident().await?.path.clone(),
            source,
            asset_context,
            ty,
            transforms,
            options,
            compile_time_info,
            side_effect_free_packages,
            inner_assets: None,
        }))
    }

    #[turbo_tasks::function]
    async fn new_with_inner_assets(
        source: ResolvedVc<Box<dyn Source>>,
        asset_context: ResolvedVc<Box<dyn AssetContext>>,
        ty: EcmascriptModuleAssetType,
        transforms: ResolvedVc<EcmascriptInputTransforms>,
        options: ResolvedVc<EcmascriptOptions>,
        compile_time_info: ResolvedVc<CompileTimeInfo>,
        side_effect_free_packages: Option<ResolvedVc<Glob>>,
        inner_assets: ResolvedVc<InnerAssets>,
    ) -> Result<Vc<Self>> {
        if inner_assets.await?.is_empty() {
            Ok(Self::new(
                *source,
                *asset_context,
                ty,
                *transforms,
                *options,
                *compile_time_info,
                side_effect_free_packages.map(|g| *g),
            ))
        } else {
            Ok(Self::cell(EcmascriptModuleAsset {
                origin_path: source.ident().await?.path.clone(),
                source,
                asset_context,
                ty,
                transforms,
                options,
                compile_time_info,
                side_effect_free_packages,
                inner_assets: Some(inner_assets),
            }))
        }
    }

    #[turbo_tasks::function]
    pub fn source(&self) -> Vc<Box<dyn Source>> {
        *self.source
    }

    #[turbo_tasks::function]
    pub fn options(&self) -> Vc<EcmascriptOptions> {
        *self.options
    }
}

/// Computes a module's side effects from parse data only.
///
/// This intentionally stays independent of [`EcmascriptModuleAsset::analyze`], since side-effect
/// information is needed while resolving references during analysis.
#[turbo_tasks::function]
async fn compute_ecmascript_module_side_effects(
    module: ResolvedVc<EcmascriptModuleAsset>,
) -> Result<Vc<ModuleSideEffects>> {
    let options = module.options().await?;
    let parsed = module.failsafe_parse().await?;
    let ParseResult::Ok {
        program,
        globals,
        eval_context,
        comments,
        ..
    } = &*parsed
    else {
        return Ok(ModuleSideEffects::SideEffectful.cell());
    };

    let directives = parse_module_turbopack_directives(program);
    let side_effects = if directives.no_side_effects {
        ModuleSideEffects::SideEffectFree
    } else if directives.constants_module && options.cross_module_constants {
        // If the module is marked as a constants module, it must be side effect free, otherwise
        // constant folding would not be safe.
        ModuleSideEffects::SideEffectFree
    } else if options.infer_module_side_effects {
        GLOBALS.set(globals, || {
            compute_module_evaluation_side_effects(program, comments, eval_context.unresolved_mark)
        })
    } else {
        ModuleSideEffects::SideEffectful
    };

    Ok(side_effects.cell())
}

impl EcmascriptModuleAsset {
    pub fn analyze(self: Vc<Self>) -> Vc<AnalyzeEcmascriptModuleResult> {
        analyze_ecmascript_module(self, None)
    }

    pub async fn parse(&self) -> Result<Vc<ParseResult>> {
        let options = self.options.await?;
        let node_env = self
            .compile_time_info
            .await?
            .defines
            .read_process_env(rcstr!("NODE_ENV"))
            .owned()
            .await?
            .unwrap_or_else(|| rcstr!("development"));
        Ok(parse(
            *self.source,
            self.ty,
            *self.transforms,
            node_env,
            // When not codegen-ing at all, turn string encoding and AST parsing issues into
            // warnings instead.
            !options.analyze_mode.is_codegen,
            options.inline_helpers,
        ))
    }

    #[tracing::instrument(level = "trace", skip_all)]
    pub(crate) async fn determine_module_type(self: Vc<Self>) -> Result<ReadRef<ModuleTypeResult>> {
        let this = self.await?;

        match this.options.await?.specified_module_type {
            SpecifiedModuleType::EcmaScript => {
                return ModuleTypeResult::new(SpecifiedModuleType::EcmaScript).await;
            }
            SpecifiedModuleType::CommonJs => {
                return ModuleTypeResult::new(SpecifiedModuleType::CommonJs).await;
            }
            SpecifiedModuleType::Automatic => {}
        }

        determine_module_type_for_directory(this.origin_path.parent()).await
    }
}

#[turbo_tasks::value_impl]
#[async_trait::async_trait]
impl Module for EcmascriptModuleAsset {
    /// Drops the parsed AST. Analysis keeps it in memory for code generation, which drops it with
    /// `final_read_hint` after its final read.
    async fn drop_code_gen_data_hint(&self) -> Result<()> {
        // Analysis and code generation read the AST through `failsafe_parse`, which returns this
        // cell, unless parsing failed and the last successful parse is kept.
        self.parse().await?.drop_content_hint().await
    }

    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let mut ident = self.source.ident().owned().await?;
        if let Some(inner_assets) = self.inner_assets {
            for (name, asset) in inner_assets.await?.iter() {
                ident = ident.with_asset(name.clone(), asset.ident().to_resolved().await?);
            }
        }
        Ok(ident
            .with_modifier(rcstr!("ecmascript"))
            .with_layer(self.asset_context.into_trait_ref().await?.layer())
            .into_vc())
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<turbopack_core::source::OptionSource> {
        Vc::cell(Some(self.source))
    }

    #[turbo_tasks::function]
    fn references(self: Vc<Self>) -> Result<Vc<ModuleReferences>> {
        Ok(self.analyze().references())
    }

    #[turbo_tasks::function]
    async fn is_self_async(self: Vc<Self>) -> Result<Vc<bool>> {
        if let Some(async_module) = *self.get_async_module().await? {
            Ok(async_module.is_self_async(self.references()))
        } else {
            Ok(Vc::cell(false))
        }
    }

    /// See `esm_export_bindings`.
    #[turbo_tasks::function]
    async fn export_bindings(self: Vc<Self>) -> Result<Vc<ExportBindings>> {
        Ok(esm_export_bindings(self.get_exports()).await?.cell())
    }

    #[turbo_tasks::function]
    async fn side_effects(self: Vc<Self>) -> Result<Vc<ModuleSideEffects>> {
        let this = self.await?;
        // Check package.json first, so that we can skip parsing the module if it's marked that way.
        // We need to respect package.json configuration over any static analysis we might do.
        Ok((match *get_side_effect_free_declaration(
            this.source.ident().await?.path.clone(),
            this.side_effect_free_packages.map(|g| *g),
        )
        .await?
        {
            SideEffectsDeclaration::SideEffectful => ModuleSideEffects::SideEffectful,
            SideEffectsDeclaration::SideEffectFree => ModuleSideEffects::SideEffectFree,
            SideEffectsDeclaration::None => *compute_ecmascript_module_side_effects(self).await?,
        })
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for EcmascriptModuleAsset {
    #[turbo_tasks::function]
    fn as_chunk_item(
        self: ResolvedVc<Self>,
        module_graph: ResolvedVc<ModuleGraph>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    ) -> Vc<Box<dyn ChunkItem>> {
        ecmascript_chunk_item(ResolvedVc::upcast(self), module_graph, chunking_context)
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for EcmascriptModuleAsset {
    #[turbo_tasks::function]
    async fn get_exports(self: Vc<Self>) -> Result<Vc<EcmascriptExports>> {
        let exports = compute_ecmascript_module_exports(self, None).await?.exports;
        if let EcmascriptExports::CommonJs(_) = &*exports.await? {
            return Ok(EcmascriptExports::CommonJs(
                self.analyze().await?.cjs_static_exports.clone(),
            )
            .cell());
        }
        Ok(*exports)
    }

    #[turbo_tasks::function]
    async fn get_async_module(self: Vc<Self>) -> Result<Vc<OptionAsyncModule>> {
        Ok(*self.analyze().await?.async_module)
    }

    #[turbo_tasks::function]
    async fn chunk_item_content(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        let span = tracing::info_span!(
            "code generation",
            name = display(self.ident().to_string().await?)
        );
        async {
            let async_module_options = self.get_async_module().module_options(async_module_info);
            let content = self.module_content(chunking_context, async_module_info);
            EcmascriptChunkItemContent::new(content, chunking_context, async_module_options)
                .to_resolved()
                .await
                .map(|r| *r)
        }
        .instrument(span)
        .await
    }

    #[turbo_tasks::function]
    fn chunk_item_output_assets(
        &self,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
    ) -> Vc<OutputAssetsWithReferenced> {
        source_output_assets(*self.source)
    }
}

#[turbo_tasks::value_impl]
impl MergeableModule for EcmascriptModuleAsset {
    #[turbo_tasks::function]
    async fn mergeability(self: ResolvedVc<Self>) -> Result<Vc<Mergeability>> {
        let mergeability = match &*self.get_exports().await? {
            EcmascriptExports::EsmExports(_) => Mergeability::Mergeable,
            // A single top-level `__turbopack_export_value__(expr)` is merged like
            // `export default expr`. Other exports are properties of the value, which are read
            // through the runtime namespace.
            EcmascriptExports::Value
                if compute_ecmascript_module_exports(*self, None)
                    .await?
                    .mergeable_export_value =>
            {
                Mergeability::MergeableWithDefaultBinding
            }
            _ => return Ok(Mergeability::NotMergeable.cell()),
        };

        // A direct `eval` can access module bindings by name, which breaks when merging
        // renames them.
        Ok(if self.analyze().await?.has_direct_eval {
            Mergeability::NotMergeable
        } else {
            mergeability
        }
        .cell())
    }

    #[turbo_tasks::function]
    async fn merge(
        self: Vc<Self>,
        modules: Vc<MergeableModulesExposed>,
        entry_points: Vc<MergeableModules>,
    ) -> Result<Vc<Box<dyn ChunkableModule>>> {
        Ok(Vc::upcast(
            *MergedEcmascriptModule::new(
                modules,
                entry_points,
                self.options().to_resolved().await?,
            )
            .await?,
        ))
    }
}

#[turbo_tasks::value_impl]
impl EvaluatableAsset for EcmascriptModuleAsset {}

#[turbo_tasks::value_impl]
impl ResolveOrigin for EcmascriptModuleAsset {
    fn origin_path(&self) -> FileSystemPath {
        self.origin_path.clone()
    }

    fn asset_context(&self) -> ResolvedVc<Box<dyn AssetContext>> {
        self.asset_context
    }
}

/// The transformed contents of an Ecmascript module.
#[turbo_tasks::value(shared)]
pub struct EcmascriptModuleContent {
    pub inner_code: Rope,
    pub source_maps: SourceMaps<StructuredSourceMap>,
    pub is_esm: bool,
    pub strict: bool,
    pub additional_ids: SmallVec<[ModuleId; 1]>,
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Hash)]
pub struct EcmascriptModuleContentOptions {
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    parsed: Option<ResolvedVc<ParseResult>>,
    specified_module_type: SpecifiedModuleType,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    references: ResolvedVc<ModuleReferences>,
    part_references: Vec<ResolvedVc<EcmascriptModulePartReference>>,
    /// `None` when the module has no ESM references.
    esm_references: Option<ResolvedVc<EsmAssetReferences>>,
    code_generation: ResolvedVc<CodeGens>,
    async_module: ResolvedVc<OptionAsyncModule>,
    source_map_generation_options: SourceMapGenerationOptions,
    original_source_map: Option<ResolvedVc<Box<dyn GenerateSourceMap>>>,
    exports: ResolvedVc<EcmascriptExports>,
    /// Set by synthetic modules that re-export but have no source of their own to analyze, so
    /// there is no `ImportMap` to classify them from.
    export_registration_mode: Option<ExportRegistrationMode>,
    async_module_info: Option<ResolvedVc<AsyncModuleInfo>>,
}

/// Generate the code of a processed virtual module under the identity of the module in the
/// graph. The code source supplies its parsed program, references, exports and async behavior;
/// the graph module supplies the identity for export usage and other code generation.
#[turbo_tasks::function]
pub async fn chunk_item_content_with_code_from(
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    code_source: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    async_module_info: Option<Vc<AsyncModuleInfo>>,
) -> Result<Vc<EcmascriptChunkItemContent>> {
    let Some(analyzable) = ResolvedVc::try_sidecast::<Box<dyn EcmascriptAnalyzable>>(code_source)
    else {
        bail!("virtual ECMAScript code source must be analyzable");
    };
    let source_options = analyzable
        .module_content_options(*chunking_context, async_module_info)
        .await?;
    let mut options = (*source_options).clone();
    options.module = module;
    let content = EcmascriptModuleContent::new(options.cell());
    let async_module_options = code_source
        .get_async_module()
        .module_options(async_module_info);
    Ok(EcmascriptChunkItemContent::new(
        content,
        *chunking_context,
        async_module_options,
    ))
}

impl EcmascriptModuleContentOptions {
    async fn merged_code_gens(
        &self,
        scope_hoisting_context: ScopeHoistingContext<'_>,
        eval_context: &EvalContext,
    ) -> Result<(Vec<CodeGeneration>, ReadRef<CodeGens>)> {
        // Don't read `parsed` here again, it will cause a recomputation as `process_parse_result`
        // has consumed the cell already.
        let EcmascriptModuleContentOptions {
            module,
            chunking_context,
            references,
            part_references,
            esm_references,
            code_generation,
            async_module,
            exports,
            export_registration_mode,
            async_module_info,
            ..
        } = self;

        async {
            let async_module_ref = async_module.await?;
            let esm_references_ref = match esm_references {
                Some(esm_references) => Some(esm_references.await?),
                None => None,
            };
            let esm_references: &[ResolvedVc<EsmAssetReference>] = esm_references_ref
                .as_deref()
                .map_or(&[], |references| references);
            // The export registration is computed first: when it can spell the whole module's
            // exports as one compact call, it also performs those imports, and reports which
            // references it subsumed so they don't emit them a second time.
            let (exports_code_gen, subsumed_imports) =
                if let EcmascriptExports::EsmExports(exports) = *exports.await? {
                    let (code_gen, subsumed) = exports
                        .code_generation(
                            **chunking_context,
                            scope_hoisting_context,
                            eval_context,
                            *module,
                            export_registration_mode
                                .unwrap_or_else(|| eval_context.imports.export_registration_mode()),
                            export_registration_mode
                                .map(|_| (part_references.as_ref(), esm_references)),
                            async_module_info.is_some(),
                        )
                        .await?;
                    (Some(code_gen), subsumed)
                } else {
                    (None, Default::default())
                };

            let additional_code_gens = [
                if let Some(async_module) = &*async_module_ref {
                    Some(
                        async_module
                            .code_generation(
                                async_module_info.map(|info| *info),
                                **references,
                                **chunking_context,
                            )
                            .await?,
                    )
                } else {
                    None
                },
                exports_code_gen,
            ];

            let part_code_gens = part_references
                .iter()
                .map(|r| {
                    r.code_generation(
                        **chunking_context,
                        scope_hoisting_context,
                        &subsumed_imports.namespaces,
                    )
                })
                .try_join()
                .await?;

            let esm_code_gens = esm_references
                .iter()
                .map(|r| {
                    r.code_generation(
                        **chunking_context,
                        scope_hoisting_context,
                        &subsumed_imports,
                    )
                })
                .try_join()
                .await?;

            let code_generation = code_generation.await?;
            let code_gens = code_generation
                .code_gens
                .iter()
                .map(|c| {
                    c.code_generation(
                        &code_generation.ast_paths,
                        **chunking_context,
                        scope_hoisting_context,
                        *module,
                        *exports,
                    )
                })
                .try_join()
                .await?;

            anyhow::Ok((
                part_code_gens
                    .into_iter()
                    .chain(esm_code_gens)
                    .chain(additional_code_gens.into_iter().flatten())
                    .chain(code_gens)
                    .collect(),
                code_generation,
            ))
        }
        .instrument(tracing::info_span!("precompute code generation"))
        .await
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptModuleContent {
    /// Creates a new [`Vc<EcmascriptModuleContent>`].
    #[turbo_tasks::function]
    pub async fn new(input: Vc<EcmascriptModuleContentOptions>) -> Result<Vc<Self>> {
        let input = input.await?;
        let EcmascriptModuleContentOptions {
            parsed,
            module,
            specified_module_type,
            source_map_generation_options,
            original_source_map,
            chunking_context,
            ..
        } = &*input;

        let ecma_emit = EcmascriptEmitOptions::get_or_default(**chunking_context).await?;

        let content = process_parse_result(
            *parsed,
            module.ident(),
            *specified_module_type,
            *source_map_generation_options,
            *original_source_map,
            &ecma_emit,
            Some(&*input),
            None,
        )
        .await?;
        emit_content(content, Default::default()).await
    }

    /// Creates a new [`Vc<EcmascriptModuleContent>`] without an analysis pass.
    #[turbo_tasks::function]
    pub async fn new_without_analysis(
        parsed: Vc<ParseResult>,
        ident: Vc<AssetIdent>,
        specified_module_type: SpecifiedModuleType,
        source_map_generation_options: SourceMapGenerationOptions,
    ) -> Result<Vc<Self>> {
        let content = process_parse_result(
            Some(parsed.to_resolved().await?),
            ident,
            specified_module_type,
            source_map_generation_options,
            None,
            EcmascriptEmitOptions::default_ref(),
            None,
            None,
        )
        .await?;
        emit_content(content, Default::default()).await
    }

    /// Creates a new [`Vc<EcmascriptModuleContent>`] from multiple modules, performing scope
    /// hoisting.
    /// - The `modules` argument is a list of all modules to be merged (and whether their exports
    ///   should be exposed).
    /// - The `entries` argument is a list of modules that should be treated as entry points for the
    ///   merged module (used to determine execution order).
    #[turbo_tasks::function]
    pub async fn new_merged(
        modules: Vec<(
            ResolvedVc<Box<dyn EcmascriptAnalyzable>>,
            MergeableModuleExposure,
        )>,
        module_options: Vec<Vc<EcmascriptModuleContentOptions>>,
        entry_points: Vec<ResolvedVc<Box<dyn EcmascriptAnalyzable>>>,
    ) -> Result<Vc<Self>> {
        async {
            let modules = modules
                .into_iter()
                .map(|(m, exposed)| {
                    (
                        ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(m).unwrap(),
                        exposed,
                    )
                })
                .collect::<FxIndexMap<_, _>>();
            let entry_points = entry_points
                .into_iter()
                .map(|m| {
                    let m =
                        ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(m).unwrap();
                    (m, modules.get_index_of(&m).unwrap())
                })
                .collect::<Vec<_>>();

            let globals_merged = Globals::default();

            // Use the options from an arbitrary module, since they should all be the same with
            // regards to emit_options and chunking_context.
            let options = module_options.last().unwrap().await?;
            let ecma_emit =
                EcmascriptEmitOptions::get_or_default(*options.chunking_context).await?;

            let contents = module_options
                .iter()
                .map(async |options| {
                    let options = options.await?;
                    let EcmascriptModuleContentOptions {
                        parsed,
                        module,
                        specified_module_type,
                        source_map_generation_options,
                        original_source_map,
                        ..
                    } = &*options;

                    let result = process_parse_result(
                        *parsed,
                        module.ident(),
                        *specified_module_type,
                        *source_map_generation_options,
                        *original_source_map,
                        &ecma_emit,
                        Some(&*options),
                        Some(ScopeHoistingOptions {
                            module: *module,
                            modules: &modules,
                        }),
                    )
                    .await?;

                    Ok((*module, result))
                })
                .try_join()
                .await?;

            // Synthetic members must not disable maps for the rest of the group.
            let source_map_generation_options = contents.iter().fold(
                SourceMapGenerationOptions::NONE,
                |mut generation, (_, content)| {
                    generation.full |= content.source_map_generation_options.full;
                    generation.shallow |= content.source_map_generation_options.shallow;
                    generation.shallow_sources_content |= content
                        .source_map_generation_options
                        .shallow_sources_content;
                    generation
                },
            );

            let (merged_ast, comments, source_maps, original_source_maps, lookup_table) =
                merge_modules(contents, &entry_points, &globals_merged).await?;

            let modules_header_width = modules.len().next_power_of_two().trailing_zeros();
            let content = CodeGenResult {
                program: merged_ast,
                source_map_generation_options,
                source_map: CodeGenResultSourceMap::ScopeHoisting {
                    modules_header_width,
                    lookup_table: lookup_table.clone(),
                    source_maps,
                },
                comments: CodeGenResultComments::ScopeHoisting {
                    modules_header_width,
                    lookup_table,
                    comments,
                },
                is_esm: true,
                strict: true,
                original_source_map: CodeGenResultOriginalSourceMap::ScopeHoisting(
                    original_source_maps,
                ),
                indent: ecma_emit.indent,
                scope_hoisting_syntax_contexts: None,
            };

            let first_entry = entry_points.first().unwrap().0;
            let additional_ids = modules
                .keys()
                // Additionally set this module factory for all modules that are exposed. The whole
                // group might be imported via a different entry import in different chunks (we only
                // ensure that the modules are in the same order, not that they form a subgraph that
                // is always imported from the same root module).
                //
                // Also skip the first entry, which is the name of the chunk item.
                .filter(|m| {
                    **m != first_entry
                        && *modules.get(*m).unwrap() == MergeableModuleExposure::External
                })
                .map(|m| m.chunk_item_id(*options.chunking_context))
                .try_join()
                .await?
                .into();

            emit_content(content, additional_ids)
                .instrument(tracing::info_span!("emit code"))
                .await
        }
        .instrument(tracing::info_span!(
            "generate merged code",
            modules = module_options.len()
        ))
        .await
    }
}

/// Comments delimiting the early hoisted statements, which [`merge_modules`] moves in front of the
/// merged module so that a cyclic importer can't re-enter it before they ran.
const EARLY_HOIST_START: &str = " TURBOPACK EARLY HOIST START";
const EARLY_HOIST_END: &str = " TURBOPACK EARLY HOIST END";

fn early_hoist_comment(text: &str) -> Comment {
    Comment {
        kind: CommentKind::Line,
        span: DUMMY_SP,
        text: text.into(),
    }
}

/// Finds the statements delimited by [`EARLY_HOIST_START`] and [`EARLY_HOIST_END`], as an inclusive
/// index range over `body` covering both delimiters. Must run before the spans are rewritten.
fn early_hoist_range(
    comments: &MutableComments,
    body: impl Iterator<Item = Span>,
) -> Option<(usize, usize)> {
    let (mut start, mut end) = (None, None);
    for (i, span) in body.enumerate() {
        let Some(leading) = comments.get_leading(span.lo) else {
            continue;
        };
        for comment in leading {
            if comment.text == EARLY_HOIST_START {
                start = Some(i);
            } else if comment.text == EARLY_HOIST_END {
                end = Some(i);
            }
        }
    }
    Some((start?, end?))
}

/// Merges multiple Ecmascript modules into a single AST, setting the syntax contexts correctly so
/// that imports work.
///
/// In `contents`, each import from another module in the group must have an Ident with
/// - a `ctxt` listed in scope_hoisting_syntax_contexts.module_contexts, and
/// - `sym` being the name of the import.
///
/// This is then used to map back to the variable name and context of the exporting module.
#[instrument(level = Level::TRACE, skip_all, name = "merge")]
#[allow(clippy::type_complexity)]
async fn merge_modules(
    mut contents: Vec<(ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>, CodeGenResult)>,
    entry_points: &Vec<(ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>, usize)>,
    globals_merged: &'_ Globals,
) -> Result<(
    Program,
    Vec<CodeGenResultComments>,
    Vec<CodeGenResultSourceMap>,
    SmallVec<[OriginalSourceMap; 1]>,
    Arc<Mutex<Vec<ModulePosition>>>,
)> {
    struct SetSyntaxContextVisitor<'a> {
        modules_header_width: u32,
        current_module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
        current_module_idx: u32,
        lookup_table: &'a mut Vec<ModulePosition>,
        /// The export syntax contexts in the current AST, which will be mapped to merged_ctxts
        reverse_module_contexts:
            FxHashMap<SyntaxContext, ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>>,
        /// For a given module, the `eval_context.imports.exports_ids`. So for a given export, this
        /// allows looking up the corresponding local binding's name and context.
        export_contexts: &'a FxHashMap<
            ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
            &'a FxHashMap<RcStr, (Id, Span)>,
        >,
        /// A fresh global SyntaxContext for each module-local context, so that we can merge them
        /// into a single global AST.
        unique_contexts_cache: &'a mut FxHashMap<
            (ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>, SyntaxContext),
            SyntaxContext,
        >,

        error: anyhow::Result<()>,
    }

    impl<'a> SetSyntaxContextVisitor<'a> {
        fn get_context_for(
            &mut self,
            module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
            local_ctxt: SyntaxContext,
        ) -> SyntaxContext {
            if let Some(&global_ctxt) = self.unique_contexts_cache.get(&(module, local_ctxt)) {
                global_ctxt
            } else {
                let global_ctxt = SyntaxContext::empty().apply_mark(Mark::new());
                self.unique_contexts_cache
                    .insert((module, local_ctxt), global_ctxt);
                global_ctxt
            }
        }
    }

    impl VisitMut for SetSyntaxContextVisitor<'_> {
        fn visit_mut_ident(&mut self, ident: &mut Ident) {
            let Ident {
                sym, ctxt, span, ..
            } = ident;

            // If this ident is an imported binding, rewrite the name and context to the
            // corresponding export in the module that exports it.
            if let Some(&module) = self.reverse_module_contexts.get(ctxt) {
                let eval_context_exports = self.export_contexts.get(&module).unwrap();
                // TODO looking up an Atom in a Map<RcStr, _>, would ideally work without creating a
                // RcStr every time.
                let sym_rc_str: RcStr = sym.as_str().into();
                let (local, local_ctxt) =
                    if let Some(((local, local_ctxt), _)) = eval_context_exports.get(&sym_rc_str) {
                        (Some(local), *local_ctxt)
                    } else if sym.starts_with("__TURBOPACK__imported__module__") {
                        // The variable corresponding to the `export * as foo from "...";` is
                        // generated in the module generating the reexport (and it's not listed in
                        // the eval_context). `EsmAssetReference::code_gen` uses a dummy span when
                        // generating this variable.
                        (None, SyntaxContext::empty())
                    } else {
                        self.error = Err(anyhow::anyhow!(
                            "Expected to find a local export for {sym} with ctxt {ctxt:#?} in \
                             {eval_context_exports:?}",
                        ));
                        return;
                    };

                let global_ctxt = self.get_context_for(module, local_ctxt);

                if let Some(local) = local {
                    *sym = local.clone();
                }
                *ctxt = global_ctxt;
                span.visit_mut_with(self);
            } else {
                ident.visit_mut_children_with(self);
            }
        }

        fn visit_mut_syntax_context(&mut self, local_ctxt: &mut SyntaxContext) {
            // The modules have their own local syntax contexts, which needs to be mapped to
            // contexts that were actually created in the merged Globals.
            let module = self
                .reverse_module_contexts
                .get(local_ctxt)
                .copied()
                .unwrap_or(self.current_module);

            let global_ctxt = self.get_context_for(module, *local_ctxt);
            *local_ctxt = global_ctxt;
        }
        fn visit_mut_span(&mut self, span: &mut Span) {
            // Encode the module index into the span, to be able to retrieve the module later for
            // finding the correct Comments and SourceMap.
            span.lo = CodeGenResultComments::encode_bytepos_with_vec(
                self.modules_header_width,
                self.current_module_idx,
                span.lo,
                self.lookup_table,
            )
            .unwrap_or_else(|err| {
                self.error = Err(err);
                span.lo
            });
            span.hi = CodeGenResultComments::encode_bytepos_with_vec(
                self.modules_header_width,
                self.current_module_idx,
                span.hi,
                self.lookup_table,
            )
            .unwrap_or_else(|err| {
                self.error = Err(err);
                span.hi
            });
        }
    }

    // Extract programs into a separate mutable list so that `content` doesn't have to be mutably
    // borrowed (and `export_contexts` doesn't have to clone).
    let mut programs = contents
        .iter_mut()
        .map(|(_, content)| content.program.take())
        .collect::<Vec<_>>();

    let export_contexts = contents
        .iter()
        .map(|(module, content)| {
            Ok((
                *module,
                content
                    .scope_hoisting_syntax_contexts
                    .as_ref()
                    .map(|(_, export_contexts)| export_contexts)
                    .context("expected exports contexts")?,
            ))
        })
        .collect::<Result<FxHashMap<_, _>>>()?;

    let mut lookup_table = Vec::new();
    let result = GLOBALS.set(globals_merged, || {
        let _ = tracing::trace_span!("merge inner").entered();
        // As an optimization, assume an average number of 5 contexts per module.
        let mut unique_contexts_cache =
            FxHashMap::with_capacity_and_hasher(contents.len() * 5, Default::default());

        let mut merged_prelude = Vec::new();
        let mut prepare_module =
            |module_count: usize,
             current_module_idx: usize,
             (module, content): &(ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>, CodeGenResult),
             program: &mut Program,
             merged_prelude: &mut Vec<ModuleItem>,
             lookup_table: &mut Vec<ModulePosition>| {
                let _ = tracing::trace_span!("prepare module").entered();
                if let CodeGenResult {
                    scope_hoisting_syntax_contexts: Some((module_contexts, _)),
                    comments: CodeGenResultComments::Single { extra_comments, .. },
                    ..
                } = content
                {
                    // The delimiter comments are keyed by the original spans, so this has to happen
                    // before the visitor below rewrites them.
                    let early_hoisted = match &*program {
                        Program::Module(module) => {
                            early_hoist_range(extra_comments, module.body.iter().map(|i| i.span()))
                        }
                        Program::Script(script) => {
                            early_hoist_range(extra_comments, script.body.iter().map(|s| s.span()))
                        }
                    };

                    let modules_header_width = module_count.next_power_of_two().trailing_zeros();
                    GLOBALS.set(globals_merged, || {
                        let mut visitor = SetSyntaxContextVisitor {
                            modules_header_width,
                            current_module: *module,
                            current_module_idx: current_module_idx as u32,
                            lookup_table,
                            reverse_module_contexts: module_contexts
                                .iter()
                                .map(|e| (*e.value(), *e.key()))
                                .collect(),
                            export_contexts: &export_contexts,
                            unique_contexts_cache: &mut unique_contexts_cache,
                            error: Ok(()),
                        };
                        program.visit_mut_with(&mut visitor);
                        visitor.error
                    })?;

                    // Move the delimited statements out, dropping the two delimiters themselves.
                    if let Some((start, end)) = early_hoisted {
                        let mut hoisted: Vec<ModuleItem> = match program {
                            Program::Module(module) => module.body.drain(start..=end).collect(),
                            Program::Script(script) => script
                                .body
                                .drain(start..=end)
                                .map(ModuleItem::Stmt)
                                .collect(),
                        };
                        hoisted.pop();
                        hoisted.remove(0);
                        merged_prelude.extend(hoisted);
                    }

                    Ok(match program.take() {
                        Program::Module(module) => Either::Left(module.body.into_iter()),
                        // A module without any ModuleItem::ModuleDecl but a
                        // SpecifiedModuleType::EcmaScript can still contain a Module::Script.
                        Program::Script(script) => {
                            Either::Right(script.body.into_iter().map(ModuleItem::Stmt))
                        }
                    })
                } else {
                    bail!("Expected scope_hosting_syntax_contexts");
                }
            };

        let mut inserted = FxHashSet::with_capacity_and_hasher(contents.len(), Default::default());
        // Start with inserting the entry points, and recursively inline all their imports.
        inserted.extend(entry_points.iter().map(|(_, i)| *i));

        let mut inserted_imports = FxHashMap::default();

        let span = tracing::trace_span!("merge ASTs");
        // Replace inserted `__turbopack_merged_esm__(i);` statements with the corresponding
        // ith-module.
        let mut queue = entry_points
            .iter()
            .map(|&(_, i)| {
                prepare_module(
                    contents.len(),
                    i,
                    &contents[i],
                    &mut programs[i],
                    &mut merged_prelude,
                    &mut lookup_table,
                )
                .map_err(|err| (i, err))
            })
            .flatten_ok()
            .rev()
            .collect::<Result<Vec<_>, _>>()?;
        let mut result = vec![];
        while let Some(item) = queue.pop() {
            if let ModuleItem::Stmt(stmt) = &item {
                match stmt {
                    Stmt::Expr(ExprStmt { expr, .. }) => {
                        if let Expr::Call(CallExpr {
                            callee: Callee::Expr(callee),
                            args,
                            ..
                        }) = &**expr
                            && callee.is_ident_ref_to("__turbopack_merged_esm__")
                        {
                            let index =
                                args[0].expr.as_lit().unwrap().as_num().unwrap().value as usize;

                            // Only insert once, otherwise the module was already executed
                            if inserted.insert(index) {
                                queue.extend(
                                    prepare_module(
                                        contents.len(),
                                        index,
                                        &contents[index],
                                        &mut programs[index],
                                        &mut merged_prelude,
                                        &mut lookup_table,
                                    )
                                    .map_err(|err| (index, err))?
                                    .into_iter()
                                    .rev(),
                                );
                            }
                            continue;
                        }
                    }
                    Stmt::Decl(Decl::Var(var)) => {
                        if let [decl] = &*var.decls
                            && let Some(name) = decl.name.as_ident()
                            && name.sym.starts_with("__TURBOPACK__imported__module__")
                        {
                            // var __TURBOPACK__imported__module__.. = __turbopack_context__.i(..);

                            // Even if these imports are not side-effect free, they only execute
                            // once, so no need to insert multiple times.
                            match inserted_imports.entry(name.sym.clone()) {
                                Entry::Occupied(entry) => {
                                    // If the import was already inserted, we can skip it. The
                                    // variable mapping minifies better but is unfortunately
                                    // necessary as the syntax contexts of the two imports are
                                    // different.
                                    let entry_ctxt = *entry.get();
                                    let new = Ident::new(name.sym.clone(), DUMMY_SP, name.ctxt);
                                    let old = Ident::new(name.sym.clone(), DUMMY_SP, entry_ctxt);
                                    result.push(ModuleItem::Stmt(
                                        quote!("var $new = $old;" as Stmt,
                                            new: Ident = new,
                                            old: Ident = old
                                        ),
                                    ));
                                    continue;
                                }
                                Entry::Vacant(entry) => {
                                    entry.insert(name.ctxt);
                                }
                            }
                        }
                    }
                    _ => (),
                }
            }

            result.push(item);
        }
        drop(span);

        let span = tracing::trace_span!("hygiene").entered();
        let mut merged_ast = Program::Module(swc_core::ecma::ast::Module {
            body: merged_prelude.into_iter().chain(result).collect(),
            span: DUMMY_SP,
            shebang: None,
        });
        merged_ast.visit_mut_with(&mut swc_core::ecma::transforms::base::hygiene::hygiene());
        drop(span);

        Ok((merged_ast, inserted))
    });

    let (merged_ast, inserted) = match result {
        Ok(v) => v,
        Err((content_idx, err)) => {
            return Err(
                // ast-grep-ignore: no-context-turbofmt
                err.context(turbofmt!("Processing {}", contents[content_idx].0.ident()).await?),
            );
        }
    };

    if cfg!(debug_assertions) && inserted.len() != contents.len() {
        bail!(
            "Not all merged modules were inserted: {:?}",
            contents
                .iter()
                .enumerate()
                .map(async |(i, m)| Ok((inserted.contains(&i), m.0.ident().to_string().await?)))
                .try_join()
                .await?,
        );
    }

    let comments = contents
        .iter_mut()
        .map(|(_, content)| content.comments.take())
        .collect::<Vec<_>>();

    let source_maps = contents
        .iter_mut()
        .map(|(_, content)| std::mem::take(&mut content.source_map))
        .collect::<Vec<_>>();

    let original_source_maps = contents
        .iter_mut()
        .flat_map(|(_, content)| match &content.original_source_map {
            CodeGenResultOriginalSourceMap::ScopeHoisting(_) => unreachable!(
                "Didn't expect nested CodeGenResultOriginalSourceMap::ScopeHoisting: {:?}",
                content.original_source_map
            ),
            CodeGenResultOriginalSourceMap::Single(map) => map.clone(),
        })
        .collect();

    Ok((
        merged_ast,
        comments,
        source_maps,
        original_source_maps,
        Arc::new(Mutex::new(lookup_table)),
    ))
}

/// Provides information about the other modules in the current scope hoisting group.
///
/// Note that this object contains interior mutability to lazily create syntax contexts in
/// `get_module_syntax_context`.
#[derive(Clone, Copy)]
pub enum ScopeHoistingContext<'a> {
    Some {
        /// The current module when scope hoisting
        module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
        /// All modules in the current group, and whether they should expose their exports
        modules:
            &'a FxIndexMap<ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>, MergeableModuleExposure>,

        is_import_mark: Mark,
        globals: &'a Arc<Globals>,
        // Interior mutability!
        module_syntax_contexts_cache:
            &'a FxDashMap<ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>, SyntaxContext>,
    },
    None,
}

impl<'a> ScopeHoistingContext<'a> {
    /// The current module when scope hoisting
    pub fn module(&self) -> Option<ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>> {
        match self {
            ScopeHoistingContext::Some { module, .. } => Some(*module),
            ScopeHoistingContext::None => None,
        }
    }

    /// Whether the current module should not expose it's exports into the module cache.
    pub fn skip_module_exports(&self) -> bool {
        match self {
            ScopeHoistingContext::Some {
                module, modules, ..
            } => match modules.get(module).unwrap() {
                MergeableModuleExposure::None => true,
                MergeableModuleExposure::Internal | MergeableModuleExposure::External => false,
            },
            ScopeHoistingContext::None => false,
        }
    }

    /// To import a specifier from another module, apply this context to the Ident
    pub fn get_module_syntax_context(
        &self,
        module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    ) -> Option<SyntaxContext> {
        match self {
            ScopeHoistingContext::Some {
                modules,
                module_syntax_contexts_cache,
                globals,
                is_import_mark,
                ..
            } => {
                if !modules.contains_key(&module) {
                    return None;
                }

                Some(match module_syntax_contexts_cache.entry(module) {
                    dashmap::Entry::Occupied(e) => *e.get(),
                    dashmap::Entry::Vacant(e) => {
                        let ctxt = GLOBALS.set(globals, || {
                            let mark = Mark::fresh(*is_import_mark);
                            SyntaxContext::empty()
                                .apply_mark(*is_import_mark)
                                .apply_mark(mark)
                        });

                        e.insert(ctxt);
                        ctxt
                    }
                })
            }
            ScopeHoistingContext::None => None,
        }
    }

    pub fn get_module_index(
        &self,
        module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    ) -> Option<usize> {
        match self {
            ScopeHoistingContext::Some { modules, .. } => modules.get_index_of(&module),
            ScopeHoistingContext::None => None,
        }
    }
}

struct CodeGenResult {
    source_map_generation_options: SourceMapGenerationOptions,
    program: Program,
    source_map: CodeGenResultSourceMap,
    comments: CodeGenResultComments,
    is_esm: bool,
    strict: bool,
    original_source_map: CodeGenResultOriginalSourceMap,
    /// Whether to indent JS output.
    indent: bool,
    #[allow(clippy::type_complexity)]
    /// (Map<Module, corresponding context for imports>, `eval_context.imports.exports_ids`)
    scope_hoisting_syntax_contexts: Option<(
        FxDashMap<ResolvedVc<Box<dyn EcmascriptChunkPlaceable + 'static>>, SyntaxContext>,
        FxHashMap<RcStr, (Id, Span)>,
    )>,
}

struct ScopeHoistingOptions<'a> {
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    modules: &'a FxIndexMap<ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>, MergeableModuleExposure>,
}

/// Lowers the single top-level `__turbopack_export_value__(expr);` statement of a merged module
/// (see [`find_export_value_statement`]) like `export default expr`, to
/// `const __TURBOPACK__default__export__ = expr;`. If the module is exposed, it is followed by
/// `__turbopack_export_value__(__TURBOPACK__default__export__, <module id>);`.
///
/// `default` imports from the other modules of the group bind to the declaration. Everything else
/// (`require()`, `import()`, and named and namespace imports) uses the value registered under the
/// module id. Named imports from within the group expose the module too, see
/// [`Mergeability::MergeableWithDefaultBinding`].
///
/// Registering the value also creates its namespace, which enumerates the properties of the value
/// and its prototypes. This is intentionally skipped along with the registration, even though it is
/// observable when the value is a `Proxy`.
struct ExportValueLowering {
    /// The span of the statement, which identifies it after the code generations.
    span: Span,
    /// The id to register the value under, or `None` if the module isn't exposed.
    module_id: Option<ModuleId>,
    /// Whether `const` can be used, otherwise `var` is used (like for `export default`).
    supports_block_scoping: bool,
}

impl ExportValueLowering {
    async fn new(
        program: &Program,
        globals: &Globals,
        eval_context: &EvalContext,
        module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        skip_module_exports: bool,
    ) -> Result<Self> {
        // Only modules with such a statement are mergeable.
        let span = GLOBALS
            .set(globals, || {
                find_export_value_statement(program, eval_context.unresolved_mark)
            })
            .and_then(|index| match program {
                Program::Module(module) => module.body.get(index).map(|item| item.span()),
                Program::Script(script) => script.body.get(index).map(|stmt| stmt.span()),
            })
            .context("merged module without a top-level export value statement")?;
        if span.is_dummy() {
            bail!("the export value statement has no span");
        }
        Ok(Self {
            span,
            module_id: if skip_module_exports {
                None
            } else {
                Some(module.chunk_item_id(chunking_context).await?)
            },
            supports_block_scoping: *chunking_context
                .environment()
                .runtime_versions()
                .supports_block_scoping()
                .await?,
        })
    }

    fn default_export_id() -> Id {
        (
            MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM.clone(),
            SyntaxContext::empty(),
        )
    }

    fn apply(&self, program: &mut Program) -> Result<()> {
        match program {
            Program::Module(module) => {
                let index = module
                    .body
                    .iter()
                    .position(|item| item.span() == self.span)
                    .context("export value statement not found")?;
                let ModuleItem::Stmt(stmt) = &mut module.body[index] else {
                    bail!("export value statement is not a statement");
                };
                if let Some(register) = self.lower(stmt)? {
                    module.body.insert(index + 1, ModuleItem::Stmt(register));
                }
            }
            Program::Script(script) => {
                let index = script
                    .body
                    .iter()
                    .position(|stmt| stmt.span() == self.span)
                    .context("export value statement not found")?;
                if let Some(register) = self.lower(&mut script.body[index])? {
                    script.body.insert(index + 1, register);
                }
            }
        }
        Ok(())
    }

    /// Replaces `stmt` with the declaration and returns the registration statement, if the module
    /// is exposed.
    fn lower(&self, stmt: &mut Stmt) -> Result<Option<Stmt>> {
        let Stmt::Expr(ExprStmt { expr, .. }) = stmt else {
            bail!("export value statement is not an expression statement");
        };
        let Expr::Call(CallExpr { callee, args, .. }) = &mut **expr else {
            bail!("export value statement is not a call");
        };
        let [arg] = &mut args[..] else {
            bail!("export value call must have a single argument");
        };
        let init = arg.expr.take();
        let binding = Ident::from(Self::default_export_id());
        let register = self.module_id.as_ref().map(|module_id| {
            Stmt::Expr(ExprStmt {
                span: DUMMY_SP,
                expr: Box::new(Expr::Call(CallExpr {
                    span: DUMMY_SP,
                    callee: callee.take(),
                    args: vec![
                        Expr::Ident(binding.clone()).into(),
                        module_id_to_lit(module_id).into(),
                    ],
                    ..Default::default()
                })),
            })
        });

        *stmt = Stmt::Decl(Decl::Var(Box::new(VarDecl {
            span: self.span,
            ctxt: Default::default(),
            kind: if self.supports_block_scoping {
                VarDeclKind::Const
            } else {
                VarDeclKind::Var
            },
            declare: false,
            decls: vec![VarDeclarator {
                span: DUMMY_SP,
                name: binding.into(),
                init: Some(init),
                definite: false,
            }],
        })));
        Ok(register)
    }
}

async fn process_parse_result(
    parsed: Option<ResolvedVc<ParseResult>>,
    ident: Vc<AssetIdent>,
    specified_module_type: SpecifiedModuleType,
    source_map_generation_options: SourceMapGenerationOptions,
    original_source_map: Option<ResolvedVc<Box<dyn GenerateSourceMap>>>,
    emit_options: &EcmascriptEmitOptions,
    options: Option<&EcmascriptModuleContentOptions>,
    scope_hoisting_options: Option<ScopeHoistingOptions<'_>>,
) -> Result<CodeGenResult> {
    with_consumed_parse_result(
        parsed,
        async |mut program, source_map, globals, eval_context, comments| -> Result<CodeGenResult> {
            let top_level_mark = eval_context.top_level_mark;
            let is_esm = eval_context.is_esm(specified_module_type);
            let strict = eval_context.imports.strict;

            let (mut code_gens, ast_paths, retain_syntax_context, prepend_ident_comment) =
                if let Some(scope_hoisting_options) = scope_hoisting_options {
                    let is_import_mark = GLOBALS.set(globals, || Mark::new());

                    let module_syntax_contexts_cache = FxDashMap::default();
                    let ctx = ScopeHoistingContext::Some {
                        module: scope_hoisting_options.module,
                        modules: scope_hoisting_options.modules,
                        module_syntax_contexts_cache: &module_syntax_contexts_cache,
                        is_import_mark,
                        globals,
                    };
                    let skip_module_exports = ctx.skip_module_exports();
                    let (code_gens, ast_paths) =
                        options.unwrap().merged_code_gens(ctx, eval_context).await?;

                    let export_contexts = &eval_context.imports.exports_ids;
                    let exports = scope_hoisting_options.module.get_exports().await?;
                    let export_value = if let EcmascriptExports::Value = &*exports {
                        Some(
                            ExportValueLowering::new(
                                &program,
                                globals,
                                eval_context,
                                scope_hoisting_options.module,
                                *options.unwrap().chunking_context,
                                skip_module_exports,
                            )
                            .await?,
                        )
                    } else {
                        None
                    };
                    let preserved_exports = match &*exports {
                        // `ExportValueLowering` declares the default export binding.
                        EcmascriptExports::Value => {
                            FxHashSet::from_iter([ExportValueLowering::default_export_id()])
                        }
                        EcmascriptExports::EsmExports(exports) => exports
                            .await?
                            .exports
                            .iter()
                            .filter(|(_, e)| matches!(e, export::EsmExport::LocalBinding(_)))
                            .map(|(name, e)| {
                                if let Some(((sym, ctxt), _)) = export_contexts.get(name) {
                                    Ok((sym.clone(), *ctxt))
                                } else {
                                    bail!("Couldn't find export {} for binding {:?}", name, e);
                                }
                            })
                            .collect::<Result<FxHashSet<_>>>()?,
                        _ => Default::default(),
                    };

                    let prepend_ident_comment = if emit_options.merged_module_comments {
                        Some(Comment {
                            kind: CommentKind::Line,
                            span: DUMMY_SP,
                            text: (&*turbofmt!(" MERGED MODULE: {}", ident).await?).into(),
                        })
                    } else {
                        None
                    };

                    (
                        code_gens,
                        Some(ast_paths),
                        Some((
                            is_import_mark,
                            module_syntax_contexts_cache,
                            preserved_exports,
                            export_value,
                        )),
                        prepend_ident_comment,
                    )
                } else if let Some(options) = options {
                    let (code_gens, ast_paths) = options
                        .merged_code_gens(ScopeHoistingContext::None, eval_context)
                        .await?;
                    (code_gens, Some(ast_paths), None, None)
                } else {
                    (vec![], None, None, None)
                };

            let extra_comments = MutableComments::new();

            // Declarations reading one namespace are combined below, and a destructuring is only
            // worth it once several bindings share one. That is knowable here and not earlier.
            let supports_destructuring = match options {
                Some(options) => {
                    *options
                        .chunking_context
                        .environment()
                        .runtime_versions()
                        .supports_destructuring()
                        .await?
                }
                None => false,
            };
            let early_hoisted_count = process_content_with_code_gens(
                &mut program,
                globals,
                ast_paths.as_deref().map(|p| &p.ast_paths),
                &mut code_gens,
                supports_destructuring,
            );

            // After the code generations, which address nodes inside of the statement by path.
            if let Some((_, _, _, Some(export_value))) = &retain_syntax_context {
                export_value.apply(&mut program)?;
            }

            // The visitors in `code_gens` may still hold clones of these comments; `take_all`
            // moves the comments out instead of copying them.
            for comments in code_gens.iter_mut().filter_map(|cg| cg.comments.take()) {
                let (leading, trailing) = comments.take_all();

                for (pos, v) in leading {
                    if !v.is_empty() {
                        extra_comments.add_leading_comments(pos, v);
                    }
                }

                for (pos, v) in trailing {
                    if !v.is_empty() {
                        extra_comments.add_trailing_comments(pos, v);
                    }
                }
            }

            GLOBALS.set(globals, || {
                // Delimit the early hoisted statements, which `merge_modules` moves in front of
                // the merged module this module is part of.
                if retain_syntax_context.is_some() && early_hoisted_count > 0 {
                    let end = Span::dummy_with_cmt();
                    extra_comments.add_leading(end.lo, early_hoist_comment(EARLY_HOIST_END));
                    let start = Span::dummy_with_cmt();
                    extra_comments.add_leading(start.lo, early_hoist_comment(EARLY_HOIST_START));
                    let (end, start) = (
                        Stmt::Empty(EmptyStmt { span: end }),
                        Stmt::Empty(EmptyStmt { span: start }),
                    );
                    match &mut program {
                        Program::Module(module) => {
                            module
                                .body
                                .insert(early_hoisted_count, ModuleItem::Stmt(end));
                            module.body.insert(0, ModuleItem::Stmt(start));
                        }
                        Program::Script(script) => {
                            script.body.insert(early_hoisted_count, end);
                            script.body.insert(0, start);
                        }
                    }
                }

                if let Some(prepend_ident_comment) = prepend_ident_comment {
                    let span = Span::dummy_with_cmt();
                    extra_comments.add_leading(span.lo, prepend_ident_comment);
                    let stmt = Stmt::Empty(EmptyStmt { span });
                    match &mut program {
                        Program::Module(module) => module.body.prepend_stmt(ModuleItem::Stmt(stmt)),
                        Program::Script(script) => script.body.prepend_stmt(stmt),
                    }
                }

                if let Some((is_import_mark, _, preserved_exports, _)) = &retain_syntax_context {
                    program.visit_mut_with(&mut hygiene_rename_only(
                        Some(top_level_mark),
                        *is_import_mark,
                        preserved_exports,
                    ));
                } else {
                    program.visit_mut_with(
                        &mut swc_core::ecma::transforms::base::hygiene::hygiene_with_config(
                            swc_core::ecma::transforms::base::hygiene::Config {
                                top_level_mark,
                                ..Default::default()
                            },
                        ),
                    );
                }
                // The fixer needs to see the comments: without them it drops the parentheses in
                // `(/* @__PURE__ */ f())()`, which moves the PURE annotation onto the outer call
                // when the code is printed (and re-parsed by the minifier), so the whole call
                // would be removed as side-effect free.
                {
                    let parsed_comments: &ImmutableComments = &comments;
                    let stores: [&dyn Comments; 2] = [parsed_comments, &extra_comments];
                    let fixer_comments = ReadOnlyComments::new(&stores);
                    program.visit_mut_with(&mut swc_core::ecma::transforms::base::fixer::fixer(
                        Some(&fixer_comments),
                    ));
                }

                // we need to remove any shebang before bundling as it's only valid as the first
                // line in a js file (not in a chunk item wrapped in the runtime)
                remove_shebang(&mut program);
                remove_directives(&mut program);
            });

            Ok(CodeGenResult {
                source_map_generation_options,
                program,
                // SWC needs source positions to preserve PURE annotations even without maps.
                source_map: CodeGenResultSourceMap::Single {
                    source_map: source_map.clone(),
                    include_in_source_map: source_map_generation_options
                        .should_generate_any_source_maps(),
                },
                comments: CodeGenResultComments::Single {
                    comments,
                    extra_comments,
                },
                is_esm,
                strict,
                original_source_map: CodeGenResultOriginalSourceMap::Single(
                    original_source_map
                        .map(|map| {
                            let file_name = source_map
                                .files()
                                .first()
                                .context("Parsed source map has no source file")?
                                .name
                                .clone();
                            anyhow::Ok((file_name, map))
                        })
                        .transpose()?,
                ),
                indent: emit_options.indent,
                scope_hoisting_syntax_contexts: retain_syntax_context.map(
                    |(_, ctxts, _, export_value)| {
                        let mut exports_ids = eval_context.take_exports_ids();
                        if let Some(export_value) = export_value {
                            exports_ids.insert(
                                rcstr!("default"),
                                (ExportValueLowering::default_export_id(), export_value.span),
                            );
                        }
                        (ctxts, exports_ids)
                    },
                ),
            })
        },
        async |parse_result| -> Result<CodeGenResult> {
            Ok(match parse_result {
                ParseResult::Ok { .. } => unreachable!(),
                ParseResult::Unparsable { messages } => {
                    let error_messages = messages
                        .as_ref()
                        .and_then(|m| m.first().map(|f| format!("\n{f}")))
                        .unwrap_or("".into());
                    let msg = &*turbofmt!(
                        "Could not parse module '{}'\n{error_messages}",
                        ident.await?.path
                    )
                    .await?;
                    let body = vec![
                        quote!(
                            "var e = new Error($msg);" as Stmt,
                            msg: Expr = Expr::Lit(msg.into()),
                        ),
                        quote!("e.code = 'MODULE_UNPARSABLE';" as Stmt),
                        quote!("throw e;" as Stmt),
                    ];

                    CodeGenResult {
                        source_map_generation_options,
                        program: Program::Script(Script {
                            span: DUMMY_SP,
                            body,
                            shebang: None,
                        }),
                        source_map: CodeGenResultSourceMap::None,
                        comments: CodeGenResultComments::Empty,
                        is_esm: false,
                        strict: false,
                        original_source_map: CodeGenResultOriginalSourceMap::Single(None),
                        indent: true,
                        scope_hoisting_syntax_contexts: None,
                    }
                }
                ParseResult::NotFound => {
                    let msg = &*turbofmt!(
                        "Could not parse module '{}', file not found",
                        ident.await?.path
                    )
                    .await?;
                    let body = vec![
                        quote!(
                            "var e = new Error($msg);" as Stmt,
                            msg: Expr = Expr::Lit(msg.into()),
                        ),
                        quote!("e.code = 'MODULE_UNPARSABLE';" as Stmt),
                        quote!("throw e;" as Stmt),
                    ];
                    CodeGenResult {
                        source_map_generation_options,
                        program: Program::Script(Script {
                            span: DUMMY_SP,
                            body,
                            shebang: None,
                        }),
                        source_map: CodeGenResultSourceMap::None,
                        comments: CodeGenResultComments::Empty,
                        is_esm: false,
                        strict: false,
                        original_source_map: CodeGenResultOriginalSourceMap::Single(None),
                        indent: true,
                        scope_hoisting_syntax_contexts: None,
                    }
                }
            })
        },
    )
    .instrument(tracing::trace_span!(
        "process parse result",
        ident = display(ident.to_string().await?),
    ))
    .await
}

/// The [`EvalContext`] handed to the success closure of [`with_consumed_parse_result`].
///
/// The closure receives this by reference rather than receiving an owned `EvalContext`, so that its
/// future doesn't have to hold a whole `EvalContext` across every await point. It still allows
/// moving data out when the parse result was uniquely owned.
enum ParsedEvalContext<'a> {
    /// The parse result was uniquely owned, so its data can be moved out.
    Owned(&'a mut EvalContext),
    /// The parse result is shared with other readers, so its data must be cloned.
    Shared(&'a EvalContext),
}

impl ParsedEvalContext<'_> {
    /// Returns `imports.exports_ids`, moving it out if owned and cloning it otherwise.
    ///
    /// When owned, `imports.exports_ids` is left empty afterwards.
    fn take_exports_ids(&mut self) -> FxHashMap<RcStr, (Id, Span)> {
        match self {
            Self::Owned(eval_context) => take(&mut eval_context.imports.exports_ids),
            Self::Shared(eval_context) => eval_context.imports.exports_ids.clone(),
        }
    }
}

impl Deref for ParsedEvalContext<'_> {
    type Target = EvalContext;

    fn deref(&self) -> &EvalContext {
        match self {
            Self::Owned(eval_context) => eval_context,
            Self::Shared(eval_context) => eval_context,
        }
    }
}

/// Try to avoid cloning the AST and Globals by unwrapping the ReadRef (and cloning otherwise).
async fn with_consumed_parse_result<T>(
    parsed: Option<ResolvedVc<ParseResult>>,
    success: impl AsyncFnOnce(
        Program,
        &Arc<SourceMap>,
        &Arc<Globals>,
        &mut ParsedEvalContext<'_>,
        Arc<ImmutableComments>,
    ) -> Result<T>,
    error: impl AsyncFnOnce(&ParseResult) -> Result<T>,
) -> Result<T> {
    let Some(parsed) = parsed else {
        let globals = Globals::new();
        let mut eval_context = GLOBALS.set(&globals, || EvalContext {
            unresolved_mark: Mark::new(),
            top_level_mark: Mark::new(),
            imports: Default::default(),
            force_free_values: Default::default(),
        });
        return success(
            Program::Module(swc_core::ecma::ast::Module::dummy()),
            &Default::default(),
            &Default::default(),
            &mut ParsedEvalContext::Owned(&mut eval_context),
            Arc::new(Default::default()),
        )
        .await;
    };

    let parsed = parsed.final_read_hint().await?;
    match &*parsed {
        ParseResult::Ok { .. } => {
            let mut parsed = ReadRef::try_unwrap(parsed);
            let (program, source_map, globals, mut eval_context, comments) = match &mut parsed {
                Ok(ParseResult::Ok {
                    program,
                    source_map,
                    globals,
                    eval_context,
                    comments,
                    ..
                }) => (
                    program.take(),
                    &*source_map,
                    &*globals,
                    ParsedEvalContext::Owned(eval_context),
                    take(comments),
                ),
                Err(parsed) => {
                    let ParseResult::Ok {
                        program,
                        source_map,
                        globals,
                        eval_context,
                        comments,
                        ..
                    } = &**parsed
                    else {
                        unreachable!();
                    };
                    (
                        program.clone(),
                        source_map,
                        globals,
                        ParsedEvalContext::Shared(eval_context),
                        comments.clone(),
                    )
                }
                _ => unreachable!(),
            };

            success(program, source_map, globals, &mut eval_context, comments).await
        }
        _ => error(&parsed).await,
    }
}

async fn emit_content(
    content: CodeGenResult,
    additional_ids: SmallVec<[ModuleId; 1]>,
) -> Result<Vc<EcmascriptModuleContent>> {
    let CodeGenResult {
        program,
        source_map_generation_options,
        source_map,
        comments,
        is_esm,
        strict,
        original_source_map,
        indent,
        scope_hoisting_syntax_contexts: _,
    } = content;

    let generate_source_map =
        source_map_generation_options.should_generate_any_source_maps() && source_map.is_some();

    // Collect identifier names for source maps before emitting
    let source_map_names = if generate_source_map {
        let mut collector = IdentCollector::default();
        program.visit_with(&mut collector);
        collector.into_map()
    } else {
        Default::default()
    };

    let mut bytes: Vec<u8> = vec![];
    // TODO: Insert this as a sourceless segment so that sourcemaps aren't affected.
    // = format!("/* {} */\n", self.module.path().to_string().await?).into_bytes();

    let mut mappings = vec![];

    let source_map = Arc::new(source_map);

    {
        let mut wr = JsWriter::new(
            // unused anyway?
            Default::default(),
            "\n",
            &mut bytes,
            generate_source_map.then_some(&mut mappings),
        );
        if !indent {
            wr.set_indent_str("");
        }

        let comments = comments.consumable();

        let mut emitter = Emitter {
            cfg: swc_core::ecma::codegen::Config::default(),
            cm: source_map.clone(),
            comments: Some(&comments as &dyn Comments),
            wr,
        };

        emitter.emit_program(&program)?;
        // Drop the AST eagerly so we don't keep it in memory while generating source maps
        drop(program);
    }

    let original_source_maps = if generate_source_map && source_map_generation_options.full {
        original_source_map
            .iter()
            .map(async |(file_name, map)| {
                anyhow::Ok((
                    file_name,
                    map.generate_source_map(SourceMapType::Full).await?,
                ))
            })
            .try_join()
            .await?
    } else {
        Vec::new()
    };
    let original_source_maps = original_source_maps
        .iter()
        .filter_map(|(file_name, map)| {
            map.as_content()
                .map(|map| (Some(*file_name), map.content()))
        })
        .collect::<Vec<_>>();

    let shallow_source_map = if generate_source_map && source_map_generation_options.shallow {
        let include_content = source_map_generation_options.shallow_sources_content
            || (source_map_generation_options.full && original_source_maps.is_empty());
        Some(generate_js_source_map(
            &*source_map,
            &mappings,
            std::iter::empty(),
            false,
            include_content,
            &source_map_names,
        )?)
    } else {
        None
    };

    let source_maps = if generate_source_map && source_map_generation_options.full {
        if let (true, Some(map)) = (original_source_maps.is_empty(), shallow_source_map.as_ref()) {
            if source_map_generation_options.shallow_sources_content {
                SourceMaps::Shared(map.clone())
            } else {
                SourceMaps::new(
                    Some(map.clone()),
                    Some(map.clone().without_sources_content()),
                )
            }
        } else {
            SourceMaps::new(
                Some(generate_js_source_map(
                    &*source_map,
                    &mappings,
                    original_source_maps,
                    matches!(
                        original_source_map,
                        CodeGenResultOriginalSourceMap::Single(_)
                    ),
                    true,
                    &source_map_names,
                )?),
                shallow_source_map,
            )
        }
    } else {
        SourceMaps::new(None, shallow_source_map)
    };

    Ok(EcmascriptModuleContent {
        inner_code: bytes.into(),
        source_maps,
        is_esm,
        strict,
        additional_ids,
    }
    .cell())
}

/// Takes the variable declaration out of a [`HoistedStmtKey::MergedValueBindings`] statement,
/// keeping only the declarators that bind something no earlier one did.
///
/// `bound` holds every binding declared so far, across all namespaces. A value binding's name is
/// unique to its value, so a binding declared again, whether through the same namespace or through
/// a re-export's, holds the same value and only the first declaration is kept.
///
/// Panics unless the statement is a variable declaration, which is the only shape that key is
/// produced with.
fn take_unbound_var_decls(stmt: Stmt, bound: &mut FxHashSet<Id>) -> Box<ast::VarDecl> {
    let Stmt::Decl(Decl::Var(mut decl)) = stmt else {
        panic!("mergeable hoisted statements must be variable declarations");
    };
    decl.decls
        .retain(|declarator| var_decl_binding(declarator).is_none_or(|id| bound.insert(id)));
    decl
}

/// The identifier a `<binding> = …` declarator binds.
fn var_decl_binding(decl: &VarDeclarator) -> Option<Id> {
    match &decl.name {
        Pat::Ident(binding) => Some(binding.to_id()),
        _ => None,
    }
}

/// Rewrites runs of declarators that read properties of one object into a destructuring of it.
///
/// `var a = ns.a, b = ns.b` becomes `var {"a": a, "b": b} = ns`, which is smaller. A lone binding
/// is left alone: a minifier that renames the local would have to write the key back out, making
/// `var {a: x} = ns` longer than `var x = ns.a`.
fn destructure_shared_namespaces(decls: &mut Vec<VarDeclarator>) {
    let mut grouped: FxIndexMap<Id, Vec<(Str, Ident)>> = FxIndexMap::default();
    let mut rest = Vec::new();

    for decl in decls.drain(..) {
        match as_namespace_read(&decl) {
            Some((namespace, key, binding)) => {
                grouped.entry(namespace).or_default().push((key, binding));
            }
            None => rest.push(decl),
        }
    }

    for (namespace, members) in grouped {
        let namespace = Ident::new(namespace.0, DUMMY_SP, namespace.1);
        if members.len() < 2 {
            // Rebuild the original single declarator, pure annotation included.
            for (key, binding) in members {
                rest.push(namespace_read_decl(&namespace, key, binding));
            }
            continue;
        }
        rest.push(VarDeclarator {
            span: DUMMY_SP,
            name: Pat::Object(ObjectPat {
                // `PURE_SP` emits a `/*#__PURE__*/` annotation, asking that the declaration be
                // dropped when the bindings are unused. On a pattern it also asserts that the
                // initializer is not nullish, which holds: it is a module namespace object.
                //
                // The annotation is only specified for calls today. Extending it to other
                // expressions is still being discussed in
                // https://github.com/javascript-compiler-hints/compiler-notations-spec/issues/16, so until
                // minifiers adopt that it is inert rather than wrong.
                span: PURE_SP,
                optional: false,
                type_ann: None,
                props: members
                    .into_iter()
                    .map(|(key, binding)| {
                        ObjectPatProp::KeyValue(KeyValuePatProp {
                            key: PropName::Str(key),
                            value: Box::new(Pat::Ident(binding.into())),
                        })
                    })
                    .collect(),
            }),
            init: Some(Box::new(Expr::Ident(namespace))),
            definite: false,
        });
    }

    *decls = rest;
}

/// Matches `<binding> = <namespace>["<key>"]`, the shape value binding declarations are built in.
fn as_namespace_read(decl: &VarDeclarator) -> Option<(Id, Str, Ident)> {
    let Pat::Ident(binding) = &decl.name else {
        return None;
    };
    let Some(Expr::Member(member)) = decl.init.as_deref() else {
        return None;
    };
    let Expr::Ident(namespace) = &*member.obj else {
        return None;
    };
    let MemberProp::Computed(prop) = &member.prop else {
        return None;
    };
    let Expr::Lit(Lit::Str(key)) = &*prop.expr else {
        return None;
    };
    Some((namespace.to_id(), key.clone(), binding.id.clone()))
}

fn namespace_read_decl(namespace: &Ident, key: Str, binding: Ident) -> VarDeclarator {
    VarDeclarator {
        span: DUMMY_SP,
        name: Pat::Ident(binding.into()),
        init: Some(Box::new(Expr::Member(MemberExpr {
            // `PURE_SP` emits a `/*#__PURE__*/` annotation, asking that the declaration be dropped
            // when the binding is unused. It is only specified for calls today, see
            // https://github.com/javascript-compiler-hints/compiler-notations-spec/issues/16, so until
            // minifiers adopt that it is inert rather than wrong.
            span: PURE_SP,
            obj: Box::new(Expr::Ident(namespace.clone())),
            prop: MemberProp::Computed(ComputedPropName {
                span: DUMMY_SP,
                expr: Box::new(Expr::Lit(Lit::Str(key))),
            }),
        }))),
        definite: false,
    }
}

/// Applies the code generations, returning the number of early hoisted statements it prepended.
#[instrument(level = Level::TRACE, skip_all, name = "apply code generation")]
fn process_content_with_code_gens(
    program: &mut Program,
    globals: &Globals,
    trie: Option<&AstPathTrie>,
    code_gens: &mut Vec<CodeGeneration>,
    supports_destructuring: bool,
) -> usize {
    let mut visitors = Vec::new();
    let mut root_visitors = Vec::new();
    let mut early_hoisted_stmts = FxIndexMap::default();
    let mut hoisted_stmts = FxIndexMap::default();
    // Every binding the mergeable statements declare so far, to drop duplicates as they arrive.
    let mut value_bindings = FxHashSet::default();
    // How many bindings each mergeable statement declares.
    let mut value_binding_counts: FxIndexMap<HoistedStmtKey, usize> = FxIndexMap::default();
    let mut early_late_stmts = FxIndexMap::default();
    let mut late_stmts = FxIndexMap::default();
    for code_gen in code_gens {
        for CodeGenerationHoistedStmt { key, stmt } in code_gen.hoisted_stmts.drain(..) {
            if !key.is_mergeable() {
                // A duplicate is the same statement again, so the first one wins.
                hoisted_stmts.entry(key).or_insert(stmt);
                continue;
            }
            let incoming = take_unbound_var_decls(stmt, &mut value_bindings);
            if incoming.decls.is_empty() {
                continue;
            }
            *value_binding_counts.entry(key.clone()).or_default() += incoming.decls.len();
            match hoisted_stmts.entry(key) {
                indexmap::map::Entry::Vacant(entry) => {
                    entry.insert(Stmt::Decl(Decl::Var(incoming)));
                }
                indexmap::map::Entry::Occupied(mut entry) => {
                    let Stmt::Decl(Decl::Var(existing)) = entry.get_mut() else {
                        unreachable!(
                            "only variable declarations are inserted under a mergeable key"
                        );
                    };
                    assert_eq!(
                        existing.kind, incoming.kind,
                        "mergeable hoisted declarations must all be of the same kind"
                    );
                    existing.decls.extend(incoming.decls);
                }
            }
        }
        for CodeGenerationHoistedStmt { key, stmt, .. } in code_gen.early_hoisted_stmts.drain(..) {
            early_hoisted_stmts.insert(key.clone(), stmt);
        }
        for CodeGenerationHoistedStmt { key, stmt, .. } in code_gen.late_stmts.drain(..) {
            late_stmts.insert(key.clone(), stmt);
        }
        for CodeGenerationHoistedStmt { key, stmt, .. } in code_gen.early_late_stmts.drain(..) {
            early_late_stmts.insert(key.clone(), stmt);
        }
        for (path, visitor) in &code_gen.visitors {
            if path.is_root() {
                root_visitors.push(&**visitor);
            } else {
                visitors.push((*path, &**visitor));
            }
        }
    }

    // Only once every declaration has arrived is it known how many bindings read each namespace,
    // so destructuring happens once here rather than on every merge.
    if supports_destructuring {
        for (key, &count) in &value_binding_counts {
            // Each key is one namespace, and a lone binding stays a plain read.
            if count < 2 {
                continue;
            }
            if let Some(Stmt::Decl(Decl::Var(decl))) = hoisted_stmts.get_mut(key) {
                destructure_shared_namespaces(&mut decl.decls);
            }
        }
    }

    GLOBALS.set(globals, || {
        if !visitors.is_empty() {
            let trie = trie.expect("code gens with visitors always come with their trie");
            let visitors = Visitors::new(trie, visitors);
            if !visitors.is_empty() {
                program.visit_mut_with_ast_path(
                    &mut ApplyVisitors::new(&visitors),
                    &mut Default::default(),
                );
            }
        }
        for pass in root_visitors {
            program.modify(pass);
        }
    });

    let early_hoisted_count = early_hoisted_stmts.len();
    match program {
        Program::Module(ast::Module { body, .. }) => {
            body.splice(
                0..0,
                early_hoisted_stmts
                    .into_values()
                    .chain(hoisted_stmts.into_values())
                    .map(ModuleItem::Stmt),
            );
            body.extend(
                early_late_stmts
                    .into_values()
                    .chain(late_stmts.into_values())
                    .map(ModuleItem::Stmt),
            );
        }
        Program::Script(Script { body, .. }) => {
            body.splice(
                0..0,
                early_hoisted_stmts
                    .into_values()
                    .chain(hoisted_stmts.into_values()),
            );
            body.extend(
                early_late_stmts
                    .into_values()
                    .chain(late_stmts.into_values()),
            );
        }
    };
    early_hoisted_count
}

/// Like `hygiene`, but only renames the Atoms without clearing all SyntaxContexts
///
/// Don't rename idents marked with `is_import_mark` (i.e. a reference to a value which is imported
/// from another merged module) or listed in `preserve_exports` (i.e. an exported local binding):
/// even if they are causing collisions, they will be handled by the next hygiene pass over the
/// whole module.
fn hygiene_rename_only(
    top_level_mark: Option<Mark>,
    is_import_mark: Mark,
    preserved_exports: &FxHashSet<Id>,
) -> impl VisitMut {
    struct HygieneRenamer<'a> {
        preserved_exports: &'a FxHashSet<Id>,
        is_import_mark: Mark,
    }
    // Copied from `hygiene_with_config`'s HygieneRenamer, but added an `preserved_exports`
    impl swc_core::ecma::transforms::base::rename::Renamer for HygieneRenamer<'_> {
        type Target = Id;

        const MANGLE: bool = false;
        const RESET_N: bool = true;

        fn new_name_for(&self, orig: &Id, n: &mut usize) -> Atom {
            let res = if *n == 0 {
                orig.0.clone()
            } else {
                format!("{}{}", orig.0, n).into()
            };
            *n += 1;
            res
        }

        fn preserve_name(&self, orig: &Id) -> bool {
            self.preserved_exports.contains(orig) || orig.1.has_mark(self.is_import_mark)
        }
    }
    swc_core::ecma::transforms::base::rename::renamer_keep_contexts(
        swc_core::ecma::transforms::base::hygiene::Config {
            top_level_mark: top_level_mark.unwrap_or_default(),
            ..Default::default()
        },
        HygieneRenamer {
            preserved_exports,
            is_import_mark,
        },
    )
}

#[derive(Default)]
enum CodeGenResultSourceMap {
    #[default]
    /// No source map should be generated for this module
    None,
    Single {
        source_map: Arc<SourceMap>,
        // False excludes this module's mappings from generated source maps;
        // SWC positions remain available for PURE annotations.
        include_in_source_map: bool,
    },
    ScopeHoisting {
        /// The bitwidth of the modules header in the spans, see
        /// [CodeGenResultComments::encode_bytepos]
        modules_header_width: u32,
        lookup_table: Arc<Mutex<Vec<ModulePosition>>>,
        source_maps: Vec<CodeGenResultSourceMap>,
    },
}

impl CodeGenResultSourceMap {
    fn is_some(&self) -> bool {
        match self {
            CodeGenResultSourceMap::None => false,
            CodeGenResultSourceMap::Single { .. }
            | CodeGenResultSourceMap::ScopeHoisting { .. } => true,
        }
    }
}

impl Debug for CodeGenResultSourceMap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CodeGenResultSourceMap::None => write!(f, "CodeGenResultSourceMap::None"),
            CodeGenResultSourceMap::Single { source_map, .. } => {
                write!(
                    f,
                    "CodeGenResultSourceMap::Single {{ source_map: {:?} }}",
                    source_map.files().clone()
                )
            }
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                source_maps,
                ..
            } => write!(
                f,
                "CodeGenResultSourceMap::ScopeHoisting {{ modules_header_width: \
                 {modules_header_width}, source_maps: {source_maps:?} }}",
            ),
        }
    }
}

impl Files for CodeGenResultSourceMap {
    fn try_lookup_source_file(
        &self,
        pos: BytePos,
    ) -> Result<Option<Arc<SourceFile>>, SourceMapLookupError> {
        match self {
            CodeGenResultSourceMap::None => Ok(None),
            CodeGenResultSourceMap::Single {
                source_map,
                include_in_source_map,
            } => {
                if *include_in_source_map {
                    source_map.try_lookup_source_file(pos)
                } else {
                    Ok(None)
                }
            }
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                source_maps,
            } => {
                let (module, pos) =
                    CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table);
                source_maps[module].try_lookup_source_file(pos)
            }
        }
    }

    fn is_in_file(&self, f: &Arc<SourceFile>, raw_pos: BytePos) -> bool {
        match self {
            CodeGenResultSourceMap::None => false,
            CodeGenResultSourceMap::Single { .. } => f.start_pos <= raw_pos && raw_pos < f.end_pos,
            CodeGenResultSourceMap::ScopeHoisting { .. } => {
                // let (module, pos) = CodeGenResultComments::decode_bytepos(*modules_header_width,
                // pos);

                // TODO optimize this, unfortunately, `SourceFile` doesn't know which `module` it
                // belongs from.
                false
            }
        }
    }

    fn map_raw_pos(&self, pos: BytePos) -> BytePos {
        match self {
            CodeGenResultSourceMap::None => BytePos::DUMMY,
            CodeGenResultSourceMap::Single { .. } => pos,
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                ..
            } => CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table).1,
        }
    }
}

impl SourceMapper for CodeGenResultSourceMap {
    fn lookup_char_pos(&self, pos: BytePos) -> Loc {
        match self {
            CodeGenResultSourceMap::None => {
                panic!("CodeGenResultSourceMap::None cannot lookup_char_pos")
            }
            CodeGenResultSourceMap::Single { source_map, .. } => source_map.lookup_char_pos(pos),
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                source_maps,
            } => {
                let (module, pos) =
                    CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table);
                source_maps[module].lookup_char_pos(pos)
            }
        }
    }
    fn span_to_lines(&self, sp: Span) -> FileLinesResult {
        match self {
            CodeGenResultSourceMap::None => {
                panic!("CodeGenResultSourceMap::None cannot span_to_lines")
            }
            CodeGenResultSourceMap::Single { source_map, .. } => source_map.span_to_lines(sp),
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                source_maps,
            } => {
                let (module, lo) = CodeGenResultComments::decode_bytepos(
                    *modules_header_width,
                    sp.lo,
                    lookup_table,
                );
                source_maps[module].span_to_lines(Span {
                    lo,
                    hi: CodeGenResultComments::decode_bytepos(
                        *modules_header_width,
                        sp.hi,
                        lookup_table,
                    )
                    .1,
                })
            }
        }
    }
    fn span_to_string(&self, sp: Span) -> String {
        match self {
            CodeGenResultSourceMap::None => {
                panic!("CodeGenResultSourceMap::None cannot span_to_string")
            }
            CodeGenResultSourceMap::Single { source_map, .. } => source_map.span_to_string(sp),
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                source_maps,
            } => {
                let (module, lo) = CodeGenResultComments::decode_bytepos(
                    *modules_header_width,
                    sp.lo,
                    lookup_table,
                );
                source_maps[module].span_to_string(Span {
                    lo,
                    hi: CodeGenResultComments::decode_bytepos(
                        *modules_header_width,
                        sp.hi,
                        lookup_table,
                    )
                    .1,
                })
            }
        }
    }
    fn span_to_filename(&self, sp: Span) -> Arc<FileName> {
        match self {
            CodeGenResultSourceMap::None => {
                panic!("CodeGenResultSourceMap::None cannot span_to_filename")
            }
            CodeGenResultSourceMap::Single { source_map, .. } => source_map.span_to_filename(sp),
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                source_maps,
            } => {
                let (module, lo) = CodeGenResultComments::decode_bytepos(
                    *modules_header_width,
                    sp.lo,
                    lookup_table,
                );
                source_maps[module].span_to_filename(Span {
                    lo,
                    hi: CodeGenResultComments::decode_bytepos(
                        *modules_header_width,
                        sp.hi,
                        lookup_table,
                    )
                    .1,
                })
            }
        }
    }
    fn merge_spans(&self, sp_lhs: Span, sp_rhs: Span) -> Option<Span> {
        match self {
            CodeGenResultSourceMap::None => {
                panic!("CodeGenResultSourceMap::None cannot merge_spans")
            }
            CodeGenResultSourceMap::Single { source_map, .. } => {
                source_map.merge_spans(sp_lhs, sp_rhs)
            }
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                source_maps,
            } => {
                let (module_lhs, lo_lhs) = CodeGenResultComments::decode_bytepos(
                    *modules_header_width,
                    sp_lhs.lo,
                    lookup_table,
                );
                let (module_rhs, lo_rhs) = CodeGenResultComments::decode_bytepos(
                    *modules_header_width,
                    sp_rhs.lo,
                    lookup_table,
                );
                if module_lhs != module_rhs {
                    return None;
                }
                source_maps[module_lhs].merge_spans(
                    Span {
                        lo: lo_lhs,
                        hi: CodeGenResultComments::decode_bytepos(
                            *modules_header_width,
                            sp_lhs.hi,
                            lookup_table,
                        )
                        .1,
                    },
                    Span {
                        lo: lo_rhs,
                        hi: CodeGenResultComments::decode_bytepos(
                            *modules_header_width,
                            sp_rhs.hi,
                            lookup_table,
                        )
                        .1,
                    },
                )
            }
        }
    }
    fn call_span_if_macro(&self, sp: Span) -> Span {
        match self {
            CodeGenResultSourceMap::None => {
                panic!("CodeGenResultSourceMap::None cannot call_span_if_macro")
            }
            CodeGenResultSourceMap::Single { source_map, .. } => source_map.call_span_if_macro(sp),
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                source_maps,
            } => {
                let (module, lo) = CodeGenResultComments::decode_bytepos(
                    *modules_header_width,
                    sp.lo,
                    lookup_table,
                );
                source_maps[module].call_span_if_macro(Span {
                    lo,
                    hi: CodeGenResultComments::decode_bytepos(
                        *modules_header_width,
                        sp.hi,
                        lookup_table,
                    )
                    .1,
                })
            }
        }
    }
    fn doctest_offset_line(&self, _line: usize) -> usize {
        panic!("doctest_offset_line is not implemented for CodeGenResultSourceMap");
    }
    fn span_to_snippet(&self, sp: Span) -> Result<String, Box<SpanSnippetError>> {
        match self {
            CodeGenResultSourceMap::None => Err(Box::new(SpanSnippetError::SourceNotAvailable {
                filename: FileName::Anon,
            })),
            CodeGenResultSourceMap::Single { source_map, .. } => source_map.span_to_snippet(sp),
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                source_maps,
            } => {
                let (module, lo) = CodeGenResultComments::decode_bytepos(
                    *modules_header_width,
                    sp.lo,
                    lookup_table,
                );
                source_maps[module].span_to_snippet(Span {
                    lo,
                    hi: CodeGenResultComments::decode_bytepos(
                        *modules_header_width,
                        sp.hi,
                        lookup_table,
                    )
                    .1,
                })
            }
        }
    }
    fn map_raw_pos(&self, pos: BytePos) -> BytePos {
        match self {
            CodeGenResultSourceMap::None => BytePos::DUMMY,
            CodeGenResultSourceMap::Single { .. } => pos,
            CodeGenResultSourceMap::ScopeHoisting {
                modules_header_width,
                lookup_table,
                ..
            } => CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table).1,
        }
    }
}
impl SourceMapperExt for CodeGenResultSourceMap {
    fn get_code_map(&self) -> &dyn SourceMapper {
        self
    }
}

type OriginalSourceMap = (Arc<FileName>, ResolvedVc<Box<dyn GenerateSourceMap>>);

#[derive(Debug)]
enum CodeGenResultOriginalSourceMap {
    Single(Option<OriginalSourceMap>),
    ScopeHoisting(SmallVec<[OriginalSourceMap; 1]>),
}

impl CodeGenResultOriginalSourceMap {
    fn iter(&self) -> impl Iterator<Item = (&FileName, ResolvedVc<Box<dyn GenerateSourceMap>>)> {
        let maps = match self {
            CodeGenResultOriginalSourceMap::Single(map) => Either::Left(map.iter()),
            CodeGenResultOriginalSourceMap::ScopeHoisting(maps) => Either::Right(maps.iter()),
        };
        maps.map(|(file_name, map)| (file_name.as_ref(), *map))
    }
}

/// Stores a module index in position 0 and the full byte position of the source map in position 1
struct ModulePosition(u32, u32);

enum CodeGenResultComments {
    Single {
        comments: Arc<ImmutableComments>,
        extra_comments: MutableComments,
    },
    ScopeHoisting {
        /// The bitwidth of the modules header in the spans, see
        /// [CodeGenResultComments::encode_bytepos]
        modules_header_width: u32,
        lookup_table: Arc<Mutex<Vec<ModulePosition>>>,
        comments: Vec<CodeGenResultComments>,
    },
    Empty,
}

unsafe impl Send for CodeGenResultComments {}
unsafe impl Sync for CodeGenResultComments {}

impl CodeGenResultComments {
    const CONTINUATION_BIT: u32 = 1 << 31;
    const SIGN_EXTENSION_BIT: u32 = 1 << 30;

    #[inline]
    fn encode_bytepos_impl(
        modules_header_width: u32,
        module: u32,
        pos: BytePos,
        push_into_lookup: &mut impl FnMut(u32, u32) -> Result<u32>,
    ) -> Result<BytePos> {
        if pos.is_dummy() {
            // nothing to encode
            return Ok(pos);
        }

        // Bit layout for encoded BytePos (32 bits):
        // [31] Continuation bit. If set (1), the remaining 31 bits [0..30] encode an index into
        //      the lookup vector where (module, original_bytepos) is stored.
        //      In this case, decoding ignores other fields and fetches from the table.
        // If not set (0):
        // [30] Sign-extend bit. Indicates whether the stolen high bits of the original bytepos
        //      were all 1s (1) or all 0s (0), so that decoding can restore the original high bits.
        // [30 - modules_header_width + 1 .. 30) Module id: modules_header_width bits immediately
        //      below the sign-extend bit.
        // [0 .. (32 - (2 + modules_header_width)) ) Remaining low bits store the truncated bytepos.
        //
        // Notes:
        // - We reserve 2 header bits always (continuation + sign-extend), so header_width =
        //   modules_header_width + 2, and pos_width = 32 - header_width.
        // - When the original value does not fit in the available pos_width with a uniform high bit
        //   pattern, we spill (set continuation) and store (module, pos) in the lookup table and
        //   encode the index with the continuation bit set.
        //
        // Example (diagrammatic only):
        // modules_header_width = 4
        // Key:
        // (c = continuation, s = sign-extend, m = module, p = pos bits, i = lookup table index)
        //
        // The continuation bit is set, and the remaining 31 bits are reinterpreted as the index
        // into the lookup table.
        // Bytes: 1iii iiii iiii iiii iiii iiii iiii iiii
        //
        // The continuation bit is not set,
        // Bytes: 0smm mmpp pppp pppp pppp pppp pppp pppp

        let header_width = modules_header_width + 2;
        let pos_width = 32 - header_width;

        let pos = pos.0;

        let old_high_bits = pos >> pos_width;
        let high_bits_set = if (2u32.pow(header_width) - 1) == old_high_bits {
            true
        } else if old_high_bits == 0 {
            false
        } else {
            // The integer is too large for our desired header width and we need to store the result
            // in our vector and set the flag to reinterpret this data as the index of
            // the vector where the element is being stored.
            let ix = push_into_lookup(module, pos)?;
            // Make sure that the index fits within the allotted bits
            assert_eq!(ix & CodeGenResultComments::CONTINUATION_BIT, 0);

            return Ok(BytePos(ix | CodeGenResultComments::CONTINUATION_BIT));
        };

        let pos = pos & !((2u32.pow(header_width) - 1) << pos_width);
        let encoded_high_bits = if high_bits_set {
            CodeGenResultComments::SIGN_EXTENSION_BIT
        } else {
            0
        };
        let encoded_module = module << pos_width;

        Ok(BytePos(encoded_module | encoded_high_bits | pos))
    }

    fn take(&mut self) -> Self {
        std::mem::replace(self, CodeGenResultComments::Empty)
    }

    fn consumable(&self) -> CodeGenResultCommentsConsumable<'_> {
        match self {
            CodeGenResultComments::Single {
                comments,
                extra_comments,
            } => CodeGenResultCommentsConsumable::Single {
                comments: comments.consumable(),
                extra_comments,
            },
            CodeGenResultComments::ScopeHoisting {
                modules_header_width,
                lookup_table,
                comments,
            } => CodeGenResultCommentsConsumable::ScopeHoisting {
                modules_header_width: *modules_header_width,
                lookup_table: lookup_table.clone(),
                comments: comments.iter().map(|c| c.consumable()).collect(),
            },
            CodeGenResultComments::Empty => CodeGenResultCommentsConsumable::Empty,
        }
    }

    fn encode_bytepos(
        modules_header_width: u32,
        module: u32,
        pos: BytePos,
        lookup_table: Arc<Mutex<Vec<ModulePosition>>>,
    ) -> Result<BytePos> {
        let mut push = |module: u32, pos_u32: u32| -> Result<u32> {
            let mut lookup_table = lookup_table
                .lock()
                .map_err(|_| anyhow!("Failed to grab lock on the index map for byte positions"))?;
            let ix = lookup_table.len() as u32;
            if ix >= 1 << 30 {
                bail!("Too many byte positions being stored");
            }
            lookup_table.push(ModulePosition(module, pos_u32));
            Ok(ix)
        };
        Self::encode_bytepos_impl(modules_header_width, module, pos, &mut push)
    }

    fn encode_bytepos_with_vec(
        modules_header_width: u32,
        module: u32,
        pos: BytePos,
        lookup_table: &mut Vec<ModulePosition>,
    ) -> Result<BytePos> {
        let mut push = |module: u32, pos_u32: u32| -> Result<u32> {
            let ix = lookup_table.len() as u32;
            if ix >= 1 << 30 {
                bail!("Too many byte positions being stored");
            }
            lookup_table.push(ModulePosition(module, pos_u32));
            Ok(ix)
        };
        Self::encode_bytepos_impl(modules_header_width, module, pos, &mut push)
    }

    fn decode_bytepos(
        modules_header_width: u32,
        pos: BytePos,
        lookup_table: &Mutex<Vec<ModulePosition>>,
    ) -> (usize, BytePos) {
        if pos.is_dummy() {
            // nothing to decode
            panic!("Cannot decode dummy BytePos");
        }

        let header_width = modules_header_width + 2;
        let pos_width = 32 - header_width;

        if (CodeGenResultComments::CONTINUATION_BIT & pos.0)
            == CodeGenResultComments::CONTINUATION_BIT
        {
            let lookup_table = lookup_table
                .lock()
                .expect("Failed to grab lock on the index map for byte position");
            let ix = pos.0 & !CodeGenResultComments::CONTINUATION_BIT;
            let ModulePosition(module, pos) = lookup_table[ix as usize];

            return (module as usize, BytePos(pos));
        }

        let high_bits_set = pos.0 >> 30 & 1 == 1;
        let module = (pos.0 << 2) >> (pos_width + 2);
        let pos = pos.0 & !((2u32.pow(header_width) - 1) << pos_width);
        let pos = if high_bits_set {
            pos | ((2u32.pow(header_width) - 1) << pos_width)
        } else {
            pos
        };
        (module as usize, BytePos(pos))
    }
}

enum CodeGenResultCommentsConsumable<'a> {
    Single {
        comments: CowComments<'a>,
        extra_comments: &'a MutableComments,
    },
    ScopeHoisting {
        modules_header_width: u32,
        lookup_table: Arc<Mutex<Vec<ModulePosition>>>,
        comments: Vec<CodeGenResultCommentsConsumable<'a>>,
    },
    Empty,
}
/// All BytePos in Spans in the AST are encoded correctly in [`merge_modules`], but the Comments
/// also contain spans. These also need to be encoded so that all pos in `mappings` are consistently
/// encoded.
fn encode_module_into_comment_span(
    modules_header_width: u32,
    module: usize,
    mut comment: Comment,
    lookup_table: Arc<Mutex<Vec<ModulePosition>>>,
) -> Comment {
    comment.span.lo = CodeGenResultComments::encode_bytepos(
        modules_header_width,
        module as u32,
        comment.span.lo,
        lookup_table.clone(),
    )
    .unwrap();
    comment.span.hi = CodeGenResultComments::encode_bytepos(
        modules_header_width,
        module as u32,
        comment.span.hi,
        lookup_table,
    )
    .unwrap();
    comment
}

impl Comments for CodeGenResultCommentsConsumable<'_> {
    fn add_leading(&self, _pos: BytePos, _cmt: Comment) {
        unimplemented!("add_leading")
    }

    fn add_leading_comments(&self, _pos: BytePos, _comments: Vec<Comment>) {
        unimplemented!("add_leading_comments")
    }

    fn has_leading(&self, pos: BytePos) -> bool {
        if pos.is_dummy() {
            return false;
        }
        match self {
            Self::Single {
                comments,
                extra_comments,
            } => comments.has_leading(pos) || extra_comments.has_leading(pos),
            Self::ScopeHoisting {
                modules_header_width,
                lookup_table,
                comments,
            } => {
                let (module, pos) =
                    CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table);
                comments[module].has_leading(pos)
            }
            Self::Empty => false,
        }
    }

    fn move_leading(&self, _from: BytePos, _to: BytePos) {
        unimplemented!("move_leading")
    }

    fn take_leading(&self, pos: BytePos) -> Option<Vec<Comment>> {
        if pos.is_dummy() {
            return None;
        }
        match self {
            Self::Single {
                comments,
                extra_comments,
            } => merge_option_vec(comments.take_leading(pos), extra_comments.take_leading(pos)),
            Self::ScopeHoisting {
                modules_header_width,
                lookup_table,
                comments,
            } => {
                let (module, pos) =
                    CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table);
                comments[module].take_leading(pos).map(|comments| {
                    comments
                        .into_iter()
                        .map(|c| {
                            encode_module_into_comment_span(
                                *modules_header_width,
                                module,
                                c,
                                lookup_table.clone(),
                            )
                        })
                        .collect()
                })
            }
            Self::Empty => None,
        }
    }

    fn get_leading(&self, pos: BytePos) -> Option<Vec<Comment>> {
        if pos.is_dummy() {
            return None;
        }
        match self {
            Self::Single {
                comments,
                extra_comments,
            } => merge_option_vec(comments.get_leading(pos), extra_comments.get_leading(pos)),
            Self::ScopeHoisting {
                modules_header_width,
                lookup_table,
                comments,
            } => {
                let (module, pos) =
                    CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table);
                comments[module].get_leading(pos).map(|comments| {
                    comments
                        .into_iter()
                        .map(|c| {
                            encode_module_into_comment_span(
                                *modules_header_width,
                                module,
                                c,
                                lookup_table.clone(),
                            )
                        })
                        .collect()
                })
            }
            Self::Empty => None,
        }
    }

    fn add_trailing(&self, _pos: BytePos, _cmt: Comment) {
        unimplemented!("add_trailing")
    }

    fn add_trailing_comments(&self, _pos: BytePos, _comments: Vec<Comment>) {
        unimplemented!("add_trailing_comments")
    }

    fn has_trailing(&self, pos: BytePos) -> bool {
        if pos.is_dummy() {
            return false;
        }
        match self {
            Self::Single {
                comments,
                extra_comments,
            } => comments.has_trailing(pos) || extra_comments.has_trailing(pos),
            Self::ScopeHoisting {
                modules_header_width,
                lookup_table,
                comments,
            } => {
                let (module, pos) =
                    CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table);
                comments[module].has_trailing(pos)
            }
            Self::Empty => false,
        }
    }

    fn move_trailing(&self, _from: BytePos, _to: BytePos) {
        unimplemented!("move_trailing")
    }

    fn take_trailing(&self, pos: BytePos) -> Option<Vec<Comment>> {
        if pos.is_dummy() {
            return None;
        }
        match self {
            Self::Single {
                comments,
                extra_comments,
            } => merge_option_vec(
                comments.take_trailing(pos),
                extra_comments.take_trailing(pos),
            ),
            Self::ScopeHoisting {
                modules_header_width,
                lookup_table,
                comments,
            } => {
                let (module, pos) =
                    CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table);
                comments[module].take_trailing(pos).map(|comments| {
                    comments
                        .into_iter()
                        .map(|c| {
                            encode_module_into_comment_span(
                                *modules_header_width,
                                module,
                                c,
                                lookup_table.clone(),
                            )
                        })
                        .collect()
                })
            }
            Self::Empty => None,
        }
    }

    fn get_trailing(&self, pos: BytePos) -> Option<Vec<Comment>> {
        if pos.is_dummy() {
            return None;
        }
        match self {
            Self::Single {
                comments,
                extra_comments,
            } => merge_option_vec(comments.get_leading(pos), extra_comments.get_leading(pos)),
            Self::ScopeHoisting {
                modules_header_width,
                lookup_table,
                comments,
            } => {
                let (module, pos) =
                    CodeGenResultComments::decode_bytepos(*modules_header_width, pos, lookup_table);
                comments[module].get_leading(pos).map(|comments| {
                    comments
                        .into_iter()
                        .map(|c| {
                            encode_module_into_comment_span(
                                *modules_header_width,
                                module,
                                c,
                                lookup_table.clone(),
                            )
                        })
                        .collect()
                })
            }
            Self::Empty => None,
        }
    }

    fn add_pure_comment(&self, _pos: BytePos) {
        unimplemented!("add_pure_comment")
    }
}

fn merge_option_vec<T>(a: Option<Vec<T>>, b: Option<Vec<T>>) -> Option<Vec<T>> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.into_iter().chain(b).collect()),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use swc_core::ecma::ast::{VarDecl, VarDeclKind};

    use super::*;

    fn eval_context_with_exports(names: &[&str]) -> EvalContext {
        GLOBALS.set(&Globals::new(), || {
            let mut eval_context = EvalContext {
                unresolved_mark: Mark::new(),
                top_level_mark: Mark::new(),
                imports: Default::default(),
                force_free_values: Default::default(),
            };
            for name in names {
                eval_context.imports.exports_ids.insert(
                    RcStr::from(*name),
                    ((Atom::from(*name), SyntaxContext::empty()), DUMMY_SP),
                );
            }
            eval_context
        })
    }

    fn sorted_keys(map: &FxHashMap<RcStr, (Id, Span)>) -> Vec<RcStr> {
        let mut keys: Vec<_> = map.keys().cloned().collect();
        keys.sort();
        keys
    }

    #[test]
    fn parsed_eval_context_owned_moves_exports_ids() {
        let mut eval_context = eval_context_with_exports(&["a", "b"]);
        let capacity = eval_context.imports.exports_ids.capacity();
        let mut parsed = ParsedEvalContext::Owned(&mut eval_context);
        assert_eq!(parsed.imports.exports_ids.len(), 2, "derefs to the context");

        let exports_ids = parsed.take_exports_ids();

        assert_eq!(sorted_keys(&exports_ids), vec![rcstr!("a"), rcstr!("b")]);
        // The map was moved, not cloned: it keeps its allocation and the source is left empty.
        assert_eq!(exports_ids.capacity(), capacity);
        assert!(eval_context.imports.exports_ids.is_empty());
        assert_eq!(eval_context.imports.exports_ids.capacity(), 0);
    }

    #[test]
    fn parsed_eval_context_shared_clones_exports_ids() {
        let eval_context = eval_context_with_exports(&["a", "b"]);
        let mut parsed = ParsedEvalContext::Shared(&eval_context);
        assert_eq!(parsed.imports.exports_ids.len(), 2, "derefs to the context");

        let exports_ids = parsed.take_exports_ids();

        assert_eq!(sorted_keys(&exports_ids), vec![rcstr!("a"), rcstr!("b")]);
        // A shared context is left untouched.
        assert_eq!(
            sorted_keys(&eval_context.imports.exports_ids),
            vec![rcstr!("a"), rcstr!("b")]
        );
    }

    #[test]
    fn source_maps_without_inputs_ignore_completeness() {
        let source_map = SourceMap::default();
        let source = source_map.new_source_file(
            FileName::Custom("input.js".into()).into(),
            "const value = 1;".to_string(),
        );
        let mappings = [(
            source.start_pos,
            swc_core::common::LineCol { line: 0, col: 0 },
        )];
        let names = Default::default();
        let generate = |complete| {
            generate_js_source_map(
                &source_map,
                &mappings,
                std::iter::empty(),
                complete,
                true,
                &names,
            )
            .unwrap()
            .to_rope()
            .to_bytes()
            .into_owned()
        };
        assert_eq!(generate(false), generate(true));
    }

    /// `var <binding> = <namespace>["<key>"]`, the shape value binding declarations arrive in.
    fn namespace_read_stmt(namespace: &str, key: &str, binding: &str) -> Stmt {
        let ident = |sym: &str| Ident::new(sym.into(), DUMMY_SP, SyntaxContext::empty());
        let key = Str {
            span: DUMMY_SP,
            value: key.into(),
            raw: None,
        };
        Stmt::Decl(Decl::Var(Box::new(VarDecl {
            span: DUMMY_SP,
            kind: VarDeclKind::Var,
            declare: false,
            ctxt: Default::default(),
            decls: vec![namespace_read_decl(&ident(namespace), key, ident(binding))],
        })))
    }

    /// Merges `stmts` the way hoisted value bindings are merged, then destructures them.
    fn merge_value_bindings(stmts: Vec<Stmt>) -> Vec<VarDeclarator> {
        let mut bound = FxHashSet::default();
        let mut decls: Vec<_> = stmts
            .into_iter()
            .flat_map(|stmt| take_unbound_var_decls(stmt, &mut bound).decls)
            .collect();
        destructure_shared_namespaces(&mut decls);
        decls
    }

    #[test]
    fn value_binding_read_through_several_namespaces_is_declared_once() {
        // A value binding's name is unique to its value, so reading it again through a
        // re-export's namespace declares nothing new.
        let decls = merge_value_bindings(vec![
            namespace_read_stmt("ns", "a", "x"),
            namespace_read_stmt("reexport", "b", "x"),
        ]);
        assert_eq!(decls.len(), 1);
        assert!(matches!(
            as_namespace_read(&decls[0]),
            Some((namespace, _, binding)) if &*namespace.0 == "ns" && &*binding.sym == "x"
        ));
    }

    #[test]
    fn value_bindings_of_one_namespace_destructure_once() {
        let decls = merge_value_bindings(vec![
            namespace_read_stmt("ns", "a", "x"),
            namespace_read_stmt("ns", "b", "y"),
            // A second use of `x` declares it again.
            namespace_read_stmt("ns", "a", "x"),
            namespace_read_stmt("other", "c", "z"),
        ]);

        assert_eq!(decls.len(), 2);
        // Several bindings of `ns` share one destructuring, each declared once. Namespaces keep
        // the order they were first read in.
        let Pat::Object(pat) = &decls[0].name else {
            panic!("expected a destructuring, got {:?}", decls[0].name);
        };
        let members: Vec<_> = pat
            .props
            .iter()
            .map(|prop| match prop {
                ObjectPatProp::KeyValue(KeyValuePatProp {
                    key: PropName::Str(key),
                    value,
                }) => {
                    let Pat::Ident(binding) = &**value else {
                        panic!("expected a binding, got {value:?}");
                    };
                    (
                        key.value.to_string_lossy().into_owned(),
                        binding.sym.to_string(),
                    )
                }
                prop => panic!("unexpected property {prop:?}"),
            })
            .collect();
        assert_eq!(
            members,
            [("a".into(), "x".into()), ("b".into(), "y".into())] as [(String, String); 2]
        );
        assert!(matches!(decls[0].init.as_deref(), Some(Expr::Ident(ns)) if &*ns.sym == "ns"));

        // A lone binding stays a plain read, which keeps its pure annotation.
        assert!(matches!(&decls[1].name, Pat::Ident(binding) if &*binding.sym == "z"));
        assert!(
            matches!(decls[1].init.as_deref(), Some(Expr::Member(member)) if member.span == PURE_SP)
        );
    }
    fn bytepos_ensure_identical(modules_header_width: u32, pos: BytePos) {
        let module_count = 2u32.pow(modules_header_width);
        let lookup_table = Arc::new(Mutex::new(Vec::new()));

        for module in [
            0,
            1,
            2,
            module_count / 2,
            module_count.wrapping_sub(5),
            module_count.wrapping_sub(1),
        ]
        .into_iter()
        .filter(|&m| m < module_count)
        {
            let encoded = CodeGenResultComments::encode_bytepos(
                modules_header_width,
                module,
                pos,
                lookup_table.clone(),
            )
            .unwrap();
            let (decoded_module, decoded_pos) =
                CodeGenResultComments::decode_bytepos(modules_header_width, encoded, &lookup_table);
            assert_eq!(
                decoded_module as u32, module,
                "Testing width {modules_header_width} and pos {pos:?}"
            );
            assert_eq!(
                decoded_pos, pos,
                "Testing width {modules_header_width} and pos {pos:?}"
            );
        }
    }

    #[test]
    fn test_encode_decode_bytepos_format() {
        let table = Arc::new(Mutex::new(Vec::new()));

        for (pos, module, modules_header_width, result) in [
            (
                0b00000000000000000000000000000101,
                0b1,
                1,
                0b00100000000000000000000000000101,
            ),
            (
                0b00000000000000000000000000000101,
                0b01,
                2,
                0b00010000000000000000000000000101,
            ),
            (
                0b11111111111111110000000000000101,
                0b0110,
                4,
                0b01011011111111110000000000000101,
            ),
            (
                BytePos::PLACEHOLDER.0,
                0b01111,
                5,
                0b01011111111111111111111111111101,
            ),
            (
                BytePos::PURE.0,
                0b01111,
                5,
                0b01011111111111111111111111111110,
            ),
            (
                BytePos::SYNTHESIZED.0,
                0b01111,
                5,
                0b01011111111111111111111111111111,
            ),
            // This is an index that should trigger the overflow to store the position into the
            // lookup table
            (
                0b00000111111111110000000000000101,
                0b0001,
                4,
                0b10000000000000000000000000000000,
            ),
            // Another one should increase the index by 1
            (
                0b00000111111111110000000000111110,
                0b0001,
                4,
                0b10000000000000000000000000000001,
            ),
            // Special case, DUMMY stays a DUMMY
            (BytePos::DUMMY.0, 0b0001, 4, BytePos::DUMMY.0),
        ] {
            let encoded = CodeGenResultComments::encode_bytepos(
                modules_header_width,
                module,
                BytePos(pos),
                table.clone(),
            )
            .unwrap();
            assert_eq!(encoded.0, result);

            // Ensure that the correct original module and bytepos are stored when overflow occurs
            if encoded.0 & CodeGenResultComments::CONTINUATION_BIT
                == CodeGenResultComments::CONTINUATION_BIT
            {
                let index = encoded.0 & !CodeGenResultComments::CONTINUATION_BIT;
                let ModulePosition(encoded_module, encoded_pos) =
                    table.lock().unwrap()[index as usize];
                assert_eq!(encoded_module, module);
                assert_eq!(encoded_pos, pos);
            }
        }
    }

    #[test]
    fn test_encode_decode_bytepos_lossless() {
        // This is copied from swc (it's not exported), comments the range above this value.
        const DUMMY_RESERVE: u32 = u32::MAX - 2_u32.pow(16);

        for modules_header_width in 1..=10 {
            for pos in [
                // BytePos::DUMMY, // This must never get decoded in the first place
                BytePos(1),
                BytePos(2),
                BytePos(100),
                BytePos(4_000_000),
                BytePos(600_000_000),
                BytePos(u32::MAX - 3), // The maximum allowed value that isn't reserved by SWC
                BytePos::PLACEHOLDER,
                BytePos::SYNTHESIZED,
                BytePos::PURE,
                BytePos(DUMMY_RESERVE),
                BytePos(DUMMY_RESERVE + 10),
                BytePos(DUMMY_RESERVE + 10000),
            ] {
                bytepos_ensure_identical(modules_header_width, pos);
            }
        }
    }
}
