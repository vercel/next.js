use std::mem::take;

use anyhow::Result;
use bincode::{Decode, Encode};
use swc_core::{
    common::DUMMY_SP,
    ecma::{
        ast::{CallExpr, Callee, Expr, ExprOrSpread, Lit},
        utils::private_ident,
    },
    quote, quote_expr,
};
use turbo_tasks::{
    NonLocalValue, ReadRef, ResolvedVc, TryJoinIterExt, ValueToString, Vc, debug::ValueDebugFormat,
};
use turbopack_core::{
    chunk::{ChunkingContext, ChunkingType},
    issue::IssueSource,
    reference::ModuleReference,
    reference_type::CommonJsReferenceSubType,
    resolve::{ModuleResolveResult, ResolveErrorMode, origin::ResolveOrigin, parse::Request},
};
use turbopack_resolve::ecmascript::cjs_resolve;

use crate::{
    ast_path_trie::{AstPathId, AstPathTrie},
    code_gen::{CodeGen, CodeGeneration},
    create_visitor,
    references::pattern_mapping::{PatternMapping, ResolveType},
    runtime_functions::{TURBOPACK_EXPORT_VALUE, TURBOPACK_REQUIRE},
};

#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("AMD define dependency {request}")]
pub struct AmdDefineAssetReference {
    origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    request: ResolvedVc<Request>,
    issue_source: IssueSource,
    error_mode: ResolveErrorMode,
}

#[turbo_tasks::value_impl]
impl AmdDefineAssetReference {
    #[turbo_tasks::function]
    pub fn new(
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        request: ResolvedVc<Request>,
        issue_source: IssueSource,
        error_mode: ResolveErrorMode,
    ) -> Vc<Self> {
        Self::cell(AmdDefineAssetReference {
            origin,
            request,
            issue_source,
            error_mode,
        })
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for AmdDefineAssetReference {
    #[turbo_tasks::plain_function]
    fn resolve_reference(&self) -> Vc<ModuleResolveResult> {
        cjs_resolve(
            *self.origin,
            *self.request,
            CommonJsReferenceSubType::Undefined,
            Some(self.issue_source),
            self.error_mode,
        )
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Parallel {
            inherit_async: false,
            hoisted: false,
        })
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.issue_source)
    }
}

#[derive(ValueDebugFormat, Debug, PartialEq, Eq, Clone, NonLocalValue, Hash, Encode, Decode)]
pub enum AmdDefineDependencyElement {
    Request {
        request: ResolvedVc<Request>,
        request_str: String,
    },
    Exports,
    Module,
    Require,
}

#[derive(
    ValueDebugFormat, Debug, PartialEq, Eq, Copy, Clone, NonLocalValue, Hash, Encode, Decode,
)]
pub enum AmdDefineFactoryType {
    Unknown,
    Function,
    Value,
}

#[derive(PartialEq, Eq, ValueDebugFormat, NonLocalValue, Hash, Debug, Encode, Decode)]
pub struct AmdDefineWithDependenciesCodeGen {
    dependencies_requests: Vec<AmdDefineDependencyElement>,
    origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    path: AstPathId,
    factory_type: AmdDefineFactoryType,
    issue_source: IssueSource,
    error_mode: ResolveErrorMode,
}

impl AmdDefineWithDependenciesCodeGen {
    pub fn new(
        dependencies_requests: Vec<AmdDefineDependencyElement>,
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        path: AstPathId,
        factory_type: AmdDefineFactoryType,
        issue_source: IssueSource,
        error_mode: ResolveErrorMode,
    ) -> Self {
        AmdDefineWithDependenciesCodeGen {
            dependencies_requests,
            origin,
            path,
            factory_type,
            issue_source,
            error_mode,
        }
    }

    pub async fn runtime_capabilities(
        &self,
    ) -> Result<crate::runtime_functions::EcmascriptRuntimeCapabilities> {
        for element in &self.dependencies_requests {
            if let AmdDefineDependencyElement::Request { request, .. } = element {
                let resolve_result = cjs_resolve(
                    *self.origin,
                    **request,
                    CommonJsReferenceSubType::Undefined,
                    Some(self.issue_source),
                    self.error_mode,
                );
                if crate::references::pattern_mapping::pattern_mapping_uses_module_context(
                    **request,
                    resolve_result,
                )
                .await?
                {
                    return Ok(
                        crate::runtime_functions::EcmascriptRuntimeCapabilities::MODULE_CONTEXT
                            | crate::runtime_functions::EcmascriptRuntimeCapabilities::ASYNC_LOADER,
                    );
                }
            }
        }
        Ok(crate::runtime_functions::EcmascriptRuntimeCapabilities::empty())
    }

    pub async fn code_generation(
        &self,
        _trie: &AstPathTrie,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
    ) -> Result<CodeGeneration> {
        let mut visitors = Vec::new();

        let resolved_elements = self
            .dependencies_requests
            .iter()
            .map(async |element| {
                Ok(match element {
                    AmdDefineDependencyElement::Request {
                        request,
                        request_str,
                    } => ResolvedElement::PatternMapping {
                        pattern_mapping: PatternMapping::resolve_request(
                            **request,
                            *self.origin,
                            chunking_context,
                            cjs_resolve(
                                *self.origin,
                                **request,
                                CommonJsReferenceSubType::Undefined,
                                Some(self.issue_source),
                                self.error_mode,
                            ),
                            ResolveType::ChunkItem,
                            None,
                        )
                        .await?,
                        request_str: request_str.to_string(),
                    },
                    AmdDefineDependencyElement::Exports => {
                        ResolvedElement::Expr(quote!("exports" as Expr))
                    }
                    AmdDefineDependencyElement::Module => {
                        ResolvedElement::Expr(quote!("module" as Expr))
                    }
                    AmdDefineDependencyElement::Require => {
                        ResolvedElement::Expr(TURBOPACK_REQUIRE.into())
                    }
                })
            })
            .try_join()
            .await?;

        let factory_type = self.factory_type;

        visitors.push(create_visitor!(
            exact,
            trie,
            self.path,
            visit_mut_call_expr,
            |call_expr: &mut CallExpr| {
                transform_amd_factory(call_expr, &resolved_elements, factory_type)
            }
        ));

        Ok(CodeGeneration::visitors(visitors))
    }
}

impl From<AmdDefineWithDependenciesCodeGen> for CodeGen {
    fn from(val: AmdDefineWithDependenciesCodeGen) -> Self {
        CodeGen::AmdDefineWithDependenciesCodeGen(Box::new(val))
    }
}

enum ResolvedElement {
    PatternMapping {
        pattern_mapping: ReadRef<PatternMapping>,
        request_str: String,
    },
    Expr(Expr),
}

/// Transforms `define([dep1, dep2], factory)` into:
/// ```js
/// __turbopack_export_value__(
///   factory(
///     __turbopack_require__(dep1),
///     __turbopack_require__(dep2),
///   ),
/// );
/// ```
fn transform_amd_factory(
    call_expr: &mut CallExpr,
    resolved_elements: &[ResolvedElement],
    factory_type: AmdDefineFactoryType,
) {
    let CallExpr { args, callee, .. } = call_expr;
    let Some(factory) = take(args).pop().map(|e| e.expr) else {
        return;
    };

    let deps = resolved_elements
        .iter()
        .map(|element| match element {
            ResolvedElement::PatternMapping {
                pattern_mapping: pm,
                request_str: request,
            } => {
                let key_expr = Expr::Lit(Lit::Str(request.as_str().into()));
                pm.create_require(key_expr)
            }
            ResolvedElement::Expr(expr) => expr.clone(),
        })
        .map(ExprOrSpread::from)
        .collect();

    match factory_type {
        AmdDefineFactoryType::Unknown => {
            // ((f, r = typeof f !== "function" ? f : f([...])) => r !== undefined &&
            // __turbopack_export_value__(r))(...)
            let f = private_ident!("f");
            let call_f = Expr::Call(CallExpr {
                args: deps,
                callee: Callee::Expr(Box::new(Expr::Ident(f.clone()))),
                span: DUMMY_SP,
                ..Default::default()
            });
            *callee = Callee::Expr(quote_expr!(
                "($f1, r = typeof $f2 !== \"function\" ? $f3 : $call_f) => r !== undefined && \
                 $turbopack_export_value(r)",
                 f1 = f.clone(),
                 f2 = f.clone(),
                 f3 = f,
                 call_f: Expr = call_f,
                 turbopack_export_value: Expr = TURBOPACK_EXPORT_VALUE.into()
            ));
            args.push(ExprOrSpread {
                expr: factory,
                spread: None,
            });
        }
        AmdDefineFactoryType::Function => {
            // (r => r !== undefined && __turbopack_export_value__(r))(...([...]))
            *callee = Callee::Expr(quote_expr!(
                "r => r !== undefined && $turbopack_export_value(r)",
                turbopack_export_value: Expr = TURBOPACK_EXPORT_VALUE.into()
            ));
            args.push(ExprOrSpread {
                expr: Box::new(Expr::Call(CallExpr {
                    args: deps,
                    callee: Callee::Expr(factory),
                    ..Default::default()
                })),
                spread: None,
            });
        }
        AmdDefineFactoryType::Value => {
            // __turbopack_export_value__(...)
            *callee = Callee::Expr(Box::new(TURBOPACK_EXPORT_VALUE.into()));
            args.push(ExprOrSpread {
                expr: factory,
                spread: None,
            });
        }
    }
}
