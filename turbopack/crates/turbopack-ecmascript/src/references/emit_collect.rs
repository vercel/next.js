use anyhow::{Result, bail};
use bincode::{Decode, Encode};
use swc_core::{
    common::DUMMY_SP,
    ecma::ast::{Expr, IdentName, Invalid, MemberExpr, MemberProp},
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{NonLocalValue, ResolvedVc, ValueToString, Vc, debug::ValueDebugFormat};
use turbopack_core::{
    chunk::{ChunkingContext, ChunkingType},
    compile_time_info::CompileTimeDefineValue,
    emit_collect::EmittedModuleReference,
    issue::IssueSource,
    module::Module,
    reference::ModuleReference,
    reference_type::EcmaScriptModulesReferenceSubType,
    resolve::{
        BindingUsage, ExportUsage, ModulePart, ModuleResolveResult, ResolveErrorMode,
        options::ResolveOptions,
        origin::{ResolveOrigin, ResolveOriginExt},
        parse::Request,
    },
};
use turbopack_resolve::ecmascript::esm_resolve;

use crate::{
    EcmascriptModuleAsset,
    analyzer::imports::ImportAnnotations,
    ast_path_trie::{AstPathId, AstPathTrie, AstPathTrieBuilder},
    code_gen::{CodeGen, CodeGeneration, IntoCodeGenReference},
    collect_module::{COLLECT_LIST_EXPORT, EcmascriptCollectModule},
    create_visitor,
    module_canonicalization::{EcmascriptModuleCanonicalization, canonicalize_ecmascript_module},
    references::{
        esm::{base::ReferencedAsset, mangle::generated_export_key},
        pattern_mapping::{PatternMapping, ResolveType},
        removal::RemovalCodeGen,
    },
    utils::AstPathRange,
};

#[turbo_tasks::value]
#[derive(Hash, Debug)]
pub struct EmitReference {
    origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    parent_module: ResolvedVc<Box<dyn Module>>,
    /// `None` denotes an explicit null target: emit the originating module.
    request: Option<ResolvedVc<Request>>,
    annotations: ImportAnnotations,
    issue_source: IssueSource,
    error_mode: ResolveErrorMode,
    export_usage: ExportUsage,
    namespace: RcStr,
    data: Option<CompileTimeDefineValue>,
    emit_to_all_entries: bool,
}

impl EmitReference {
    pub fn new(
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        parent_module: ResolvedVc<Box<dyn Module>>,
        request: Option<ResolvedVc<Request>>,
        issue_source: IssueSource,
        annotations: ImportAnnotations,
        error_mode: ResolveErrorMode,
        export_usage: ExportUsage,
        namespace: RcStr,
        data: Option<CompileTimeDefineValue>,
        emit_to_all_entries: bool,
    ) -> Self {
        EmitReference {
            origin,
            parent_module,
            request,
            issue_source,
            annotations,
            error_mode,
            export_usage,
            namespace,
            data,
            emit_to_all_entries,
        }
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for EmitReference {
    #[turbo_tasks::function]
    async fn resolve_reference(&self) -> Result<Vc<ModuleResolveResult>> {
        let origin = if let Some(transition) = self.annotations.transition() {
            self.origin
                .with_transition(transition.into())
                .await?
                .to_resolved()
                .await?
        } else {
            self.origin
        };

        if self.annotations.turbopack_loader().is_some()
            || self.annotations.turbopack_rename_as().is_some()
            || self.annotations.turbopack_module_type().is_some()
        {
            // TODO implement
            bail!(
                "turbopack_loader, turbopack_rename_as, and turbopack_module_type annotations are \
                 not yet supported for emit references"
            );
        }

        let Some(request) = self.request else {
            if self.annotations.transition().is_some() {
                bail!("Transitions are not supported with a null emit target");
            }
            // Match normal imports' canonical facade/parts without resolving a filename. A raw
            // asset and its facade can share an ident and must not coexist in the module graph.
            let module = if let Some(module) =
                ResolvedVc::try_downcast_type::<EcmascriptModuleAsset>(self.parent_module)
            {
                let options = module.options().await?;
                let canonicalization = if options.module_fragments_enabled {
                    EcmascriptModuleCanonicalization::ModuleFragments(ModulePart::facade())
                } else if options.follow_reexports {
                    EcmascriptModuleCanonicalization::FollowReexports(None)
                } else {
                    EcmascriptModuleCanonicalization::None
                };
                ResolvedVc::upcast(
                    canonicalize_ecmascript_module(*module, canonicalization)
                        .to_resolved()
                        .await?,
                )
            } else {
                self.parent_module
            };
            return Ok(*ModuleResolveResult::module(module));
        };

        esm_resolve(
            *origin,
            *request,
            EcmaScriptModulesReferenceSubType::Emit,
            self.error_mode,
            Some(self.issue_source),
        )
        .await
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Emitted {
            namespace: self.namespace.clone(),
            emit_to_all_entries: self.emit_to_all_entries,
        })
    }

    fn binding_usage(&self) -> BindingUsage {
        BindingUsage {
            import: Default::default(),
            export: self.export_usage.clone(),
        }
    }
}

#[turbo_tasks::value_impl]
impl ValueToString for EmitReference {
    #[turbo_tasks::function]
    async fn to_string(&self) -> Result<Vc<RcStr>> {
        let target = match self.request {
            Some(request) => (*request.to_string().await?).clone(),
            None => rcstr!("<self>"),
        };
        Ok(Vc::cell(format!("emit {target} {}", self.namespace).into()))
    }
}

#[turbo_tasks::value_impl]
impl EmittedModuleReference for EmitReference {
    #[turbo_tasks::function]
    fn data(&self) -> Vc<CompileTimeDefineValue> {
        self.data
            .clone()
            .unwrap_or(CompileTimeDefineValue::Undefined)
            .cell()
    }
}

impl IntoCodeGenReference for EmitReference {
    fn into_reference(self) -> ResolvedVc<Box<dyn ModuleReference>> {
        ResolvedVc::upcast(self.resolved_cell())
    }

    fn into_code_gen_reference(
        self,
        trie: &AstPathTrieBuilder,
        path: AstPathId,
    ) -> (ResolvedVc<Box<dyn ModuleReference>>, CodeGen) {
        let reference = self.resolved_cell();
        // The reference is on the import specifier; the statement to remove is its parent.
        let path = trie.parent_or_root(path);
        (
            ResolvedVc::upcast(reference),
            CodeGen::RemovalCodeGen(RemovalCodeGen::new(
                rcstr!("TURBOPACK collect"),
                AstPathRange::Exact(path),
            )),
        )
    }
}

#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("collect {namespace}")]
pub struct CollectReference {
    origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    parent_module: ResolvedVc<Box<dyn Module>>,
    namespace: RcStr,
}

impl CollectReference {
    pub fn new(
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        parent_module: ResolvedVc<Box<dyn Module>>,
        namespace: RcStr,
    ) -> Self {
        CollectReference {
            origin,
            parent_module,
            namespace,
        }
    }
}

fn collect_request() -> Vc<Request> {
    Request::parse_string(rcstr!("data:text/javascript,"))
}
#[turbo_tasks::function]
async fn with_data_uri(options: Vc<ResolveOptions>) -> Result<Vc<ResolveOptions>> {
    let mut options: ResolveOptions = options.owned().await?;
    options.parse_data_uris = true;
    Ok(options.cell())
}

#[turbo_tasks::value_impl]
impl ModuleReference for CollectReference {
    #[turbo_tasks::function]
    async fn resolve_reference(&self) -> Result<Vc<ModuleResolveResult>> {
        let origin = self.origin.into_trait_ref().await?;

        // TODO eventually, you might want to be able to use multiple different collect modules here
        Ok(*ModuleResolveResult::module(ResolvedVc::upcast(
            EcmascriptCollectModule::new(
                *self.parent_module,
                self.namespace.clone(),
                *origin.asset_context(),
            )
            .to_resolved()
            .await?,
        )))
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::PerEntry)
    }
}

impl IntoCodeGenReference for CollectReference {
    fn into_reference(self) -> ResolvedVc<Box<dyn ModuleReference>> {
        ResolvedVc::upcast(self.resolved_cell())
    }

    fn into_code_gen_reference(
        self,
        trie: &AstPathTrieBuilder,
        path: AstPathId,
    ) -> (ResolvedVc<Box<dyn ModuleReference>>, CodeGen) {
        let reference = self.resolved_cell();
        let path = trie.parent_or_root(path);
        (
            ResolvedVc::upcast(reference),
            CodeGen::CollectReferenceCodeGen(CollectReferenceCodeGen { reference, path }),
        )
    }
}

#[derive(PartialEq, Eq, ValueDebugFormat, NonLocalValue, Hash, Debug, Encode, Decode)]
pub struct CollectReferenceCodeGen {
    reference: ResolvedVc<CollectReference>,
    path: AstPathId,
}

impl CollectReferenceCodeGen {
    pub async fn code_generation(
        &self,
        trie: &AstPathTrie,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
    ) -> Result<CodeGeneration> {
        let reference = self.reference.await?;

        let pm = PatternMapping::resolve_request(
            collect_request(),
            *reference.origin,
            chunking_context,
            self.reference.resolve_reference(),
            ResolveType::ChunkItem,
            Some(Vc::upcast(*self.reference)),
        )
        .await?;
        let mut visitors = Vec::new();

        // The collect module's own `getList` export is mangled like any other, so resolve the key
        // it is actually emitted under rather than hard-coding the source name. Both sides ask the
        // same module, so they always agree; when that module keeps its original names this is
        // just `getList` again.
        let export =
            match ReferencedAsset::from_resolve_result(self.reference.resolve_reference()).await? {
                ReferencedAsset::Some(module) => {
                    generated_export_key(module, chunking_context, &COLLECT_LIST_EXPORT).await?
                }
                _ => COLLECT_LIST_EXPORT.clone(),
            };

        visitors.push(create_visitor!(
            trie,
            self.path,
            visit_mut_expr,
            |expr: &mut Expr| {
                *expr = Expr::Member(MemberExpr {
                    span: DUMMY_SP,
                    obj: Box::new(pm.create_require(Expr::Invalid(Invalid::default()))),
                    prop: MemberProp::Ident(IdentName::new(export.as_str().into(), DUMMY_SP)),
                });
            }
        ));

        Ok(CodeGeneration::visitors(visitors))
    }
}
