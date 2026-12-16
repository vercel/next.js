use std::{borrow::Cow, collections::HashSet, sync::Arc};

use anyhow::Result;
use bincode::{Decode, Encode};
use rustc_hash::{FxHashMap, FxHashSet};
use swc_core::{
    common::DUMMY_SP,
    ecma::ast::{ArrayLit, CallExpr, Callee, Expr, ExprOrSpread, Lit},
    quote, quote_expr,
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    NonLocalValue, OrderedAutoMap, ResolvedVc, TryJoinIterExt, ValueToString, Vc,
    debug::ValueDebugFormat,
};
use turbopack_core::{
    chunk::{
        ChunkableModule, ChunkingContext, ModuleChunkItemIdExt, ModuleId, worker_type::WorkerType,
    },
    issue::{
        IssueExt, IssueSeverity, StyledString, code_gen::CodeGenerationIssue,
        module::emit_unknown_module_type_error,
    },
    module::Module,
    reference::ModuleReference,
    resolve::{
        ExternalType, ModuleResolveResult, ModuleResolveResultItem, origin::ResolveOrigin,
        parse::Request,
    },
};

use crate::{
    references::{
        esm::base::DeferredNamespaceKey,
        util::{
            request_to_string, throw_module_not_found_error_expr, throw_module_not_found_expr,
            throw_module_not_found_expr_async,
        },
    },
    runtime_functions::{
        TURBOPACK_ASYNC_LOADER, TURBOPACK_DEFER_NAMESPACE, TURBOPACK_EXTERNAL_IMPORT,
        TURBOPACK_EXTERNAL_REQUIRE, TURBOPACK_IMPORT, TURBOPACK_IMPORT_DEFER,
        TURBOPACK_MODULE_CONTEXT, TURBOPACK_REQUIRE,
    },
    utils::module_id_to_lit,
};

#[derive(PartialEq, Eq, ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub(crate) enum SinglePatternMapping {
    /// Invalid request.
    Invalid,
    /// Unresolvable request.
    Unresolvable(String),
    /// Ignored request.
    Ignored,
    /// Constant request that always maps to the same module.
    ///
    /// ### Example
    /// ```js
    /// require("./module")
    /// ```
    Module(ModuleId),
    /// Constant request that always maps to the same module.
    /// This is used for dynamic imports.
    /// Module id points to a loader module.
    ///
    /// ### Example
    /// ```js
    /// import("./module")
    /// ```
    ModuleLoader(ModuleId),
    /// External reference with request and type
    External(RcStr, ExternalType),
    /// The target was unused and dropped from the module graph, so nothing is loaded for it.
    Dropped,
}

/// A mapping from a request pattern (e.g. "./module", `./images/${name}.png`)
/// to corresponding module ids. The same pattern can map to multiple module ids
/// at runtime when using variable interpolation.
#[turbo_tasks::value]
pub(crate) enum PatternMapping {
    /// Constant request that always maps to the same module.
    ///
    /// ### Example
    /// ```js
    /// require("./module")
    /// ```
    Single(SinglePatternMapping),
    /// Variable request that can map to different modules at runtime.
    ///
    /// ### Example
    /// ```js
    /// require(`./images/${name}.png`)
    /// ```
    Map(OrderedAutoMap<RcStr, SinglePatternMapping>),
}

#[turbo_tasks::task_input]
#[derive(Copy, Clone, Debug, Eq, PartialEq, Hash, Encode, Decode)]
pub(crate) enum ResolveType {
    AsyncChunkLoader,
    WorkerLoader(WorkerType),
    ChunkItem,
}

impl SinglePatternMapping {
    pub fn create_id(&self, key_expr: Cow<'_, Expr>) -> Expr {
        match self {
            Self::Invalid => {
                quote!(
                    "(() => {throw new Error('could not resolve \"' + $arg + '\" into a module');})()" as Expr,
                    arg: Expr = key_expr.into_owned()
                )
            }
            Self::Unresolvable(request) => throw_module_not_found_expr(request),
            Self::Ignored | Self::Dropped => {
                quote!("undefined" as Expr)
            }
            Self::Module(module_id) | Self::ModuleLoader(module_id) => module_id_to_lit(module_id),
            Self::External(s, _) => Expr::Lit(Lit::Str(s.as_str().into())),
        }
    }

    pub fn create_require(&self, key_expr: Cow<'_, Expr>) -> Expr {
        match self {
            Self::Invalid => self.create_id(key_expr),
            Self::Unresolvable(request) => throw_module_not_found_expr(request),
            Self::Ignored => quote!("{}" as Expr),
            Self::Dropped => quote!("0" as Expr),
            Self::Module(_) | Self::ModuleLoader(_) => quote!(
                "$turbopack_require($arg)" as Expr,
                turbopack_require: Expr = TURBOPACK_REQUIRE.into(),
                arg: Expr = self.create_id(key_expr)
            ),
            Self::External(request, ExternalType::CommonJs) => quote!(
                "$turbopack_external_require($arg, () => require($arg))" as Expr,
                turbopack_external_require: Expr = TURBOPACK_EXTERNAL_REQUIRE.into(),
                arg: Expr = request.as_str().into()
            ),
            Self::External(request, ty) => throw_module_not_found_error_expr(
                request,
                &format!("Unsupported external type {ty:?} for commonjs reference"),
            ),
        }
    }

    pub fn create_import(&self, key_expr: Cow<'_, Expr>) -> Expr {
        match self {
            Self::Invalid => {
                let error = quote_expr!(
                    "() => {throw new Error('could not resolve \"' + $arg + '\" into a module');}",
                    arg: Expr = key_expr.into_owned()
                );
                Expr::Call(CallExpr {
                    callee: Callee::Expr(quote_expr!("Promise.resolve().then")),
                    args: vec![ExprOrSpread {
                        spread: None,
                        expr: error,
                    }],
                    span: DUMMY_SP,
                    ..Default::default()
                })
            }
            Self::Unresolvable(request) => throw_module_not_found_expr_async(request),
            // Externals are replaced with modules that import them, which decide how to do
            // that, in every context that produces code that runs.
            Self::External(_, ExternalType::EcmaScriptModule) => Expr::Call(CallExpr {
                callee: Callee::Expr(Box::new(TURBOPACK_EXTERNAL_IMPORT.into())),
                args: vec![ExprOrSpread {
                    spread: None,
                    expr: Box::new(key_expr.into_owned()),
                }],
                span: DUMMY_SP,
                ..Default::default()
            }),
            Self::External(_, ExternalType::CommonJs | ExternalType::Url) => Expr::Call(CallExpr {
                callee: Callee::Expr(quote_expr!("Promise.resolve().then")),
                args: vec![ExprOrSpread {
                    spread: None,
                    expr: quote_expr!(
                        "() => $turbopack_external_require($arg, () => require($arg), true)",
                        turbopack_external_require: Expr = TURBOPACK_EXTERNAL_REQUIRE.into(),
                        arg: Expr = key_expr.into_owned()
                    ),
                }],
                span: DUMMY_SP,
                ..Default::default()
            }),
            #[allow(unreachable_patterns)]
            Self::External(request, ty) => throw_module_not_found_error_expr(
                request,
                &format!("Unsupported external type {ty:?} for dynamic import reference"),
            ),
            Self::ModuleLoader(module_id) => {
                quote!("$turbopack_async_loader($id)" as Expr,
                    turbopack_async_loader: Expr = TURBOPACK_ASYNC_LOADER.into(),
                    id: Expr = module_id_to_lit(module_id)
                )
            }
            Self::Ignored | Self::Dropped => {
                quote!("Promise.resolve({})" as Expr)
            }
            Self::Module(_) => Expr::Call(CallExpr {
                callee: Callee::Expr(quote_expr!("Promise.resolve().then")),
                args: vec![ExprOrSpread {
                    spread: None,
                    expr: quote_expr!(
                        "() => $turbopack_import($arg)",
                        turbopack_import: Expr = TURBOPACK_IMPORT.into(),
                        arg: Expr = self.create_id(key_expr)
                    ),
                }],
                span: DUMMY_SP,
                ..Default::default()
            }),
        }
    }
    /// Like [`SinglePatternMapping::create_import`], but for `import.defer(...)`: the promise
    /// resolves to a deferred namespace, which evaluates the module on first access. Async
    /// modules are evaluated eagerly instead. `targets` describes the possible target modules (see
    /// [`DeferTargets`]).
    ///
    /// ESM externals are async modules, so they are always evaluated eagerly.
    pub fn create_import_defer(&self, key_expr: Cow<'_, Expr>, targets: &DeferTargets) -> Expr {
        match self {
            Self::ModuleLoader(module_id) => {
                // The async loader evaluates async modules eagerly.
                let defer = match targets.get(module_id).and_then(|t| t.exports.as_deref()) {
                    Some(exports) => export_names_array(exports),
                    None => quote!("true" as Expr),
                };
                quote!("$turbopack_async_loader($id, $defer)" as Expr,
                    turbopack_async_loader: Expr = TURBOPACK_ASYNC_LOADER.into(),
                    id: Expr = module_id_to_lit(module_id),
                    defer: Expr = defer
                )
            }
            Self::Module(module_id)
                if let Some(DeferTarget {
                    exports,
                    async_flag: Some(async_flag),
                }) = targets.get(module_id) =>
            {
                // Without async chunk loading: the async flag module tells whether the module
                // is async (and has to be evaluated eagerly).
                let exports = match exports {
                    Some(exports) => export_names_array(exports),
                    None => quote!("void 0" as Expr),
                };
                Expr::Call(CallExpr {
                    callee: Callee::Expr(quote_expr!("Promise.resolve().then")),
                    args: vec![ExprOrSpread {
                        spread: None,
                        expr: quote_expr!(
                            "() => $turbopack_require($flag) ? Promise.resolve($turbopack_import($id)).then((ns) => $turbopack_defer_namespace(() => ns, $exports, $id)) : $turbopack_defer_namespace($turbopack_import_defer($id), $exports, $id)",
                            turbopack_require: Expr = TURBOPACK_REQUIRE.into(),
                            flag: Expr = module_id_to_lit(async_flag),
                            turbopack_import: Expr = TURBOPACK_IMPORT.into(),
                            turbopack_import_defer: Expr = TURBOPACK_IMPORT_DEFER.into(),
                            turbopack_defer_namespace: Expr = TURBOPACK_DEFER_NAMESPACE.into(),
                            id: Expr = module_id_to_lit(module_id),
                            exports: Expr = exports,
                        ),
                    }],
                    span: DUMMY_SP,
                    ..Default::default()
                })
            }
            Self::External(request, ExternalType::CommonJs) => Expr::Call(CallExpr {
                callee: Callee::Expr(quote_expr!("Promise.resolve().then")),
                args: vec![ExprOrSpread {
                    spread: None,
                    expr: quote_expr!(
                        "() => $turbopack_defer_namespace($turbopack_import_defer(() => $turbopack_external_require($arg, () => require($arg), true)), void 0, $key)",
                        turbopack_defer_namespace: Expr = TURBOPACK_DEFER_NAMESPACE.into(),
                        turbopack_import_defer: Expr = TURBOPACK_IMPORT_DEFER.into(),
                        turbopack_external_require: Expr = TURBOPACK_EXTERNAL_REQUIRE.into(),
                        arg: Expr = key_expr.into_owned(),
                        key: Expr = DeferredNamespaceKey::External(request.clone()).to_expr()
                    ),
                }],
                span: DUMMY_SP,
                ..Default::default()
            }),
            _ => self.create_import(key_expr),
        }
    }
}

/// A possible target module of an `import.defer()`, see [`DeferTargets`].
#[derive(Debug, Clone, Default)]
pub struct DeferTarget {
    /// The statically known export names of the module, used to create the deferred namespace
    /// with getters instead of a `Proxy`.
    pub exports: Option<Arc<[RcStr]>>,
    /// The id of the [`crate::async_chunk::async_flag::AsyncModuleFlagModule`] of the module.
    pub async_flag: Option<ModuleId>,
}

/// The possible target modules of an `import.defer()`, by the module id used in the pattern
/// mapping (the id of the module, or of its async loader).
pub type DeferTargets = FxHashMap<ModuleId, DeferTarget>;

fn export_names_array(exports: &[RcStr]) -> Expr {
    Expr::Array(ArrayLit {
        span: DUMMY_SP,
        elems: exports
            .iter()
            .map(|export| {
                Some(ExprOrSpread {
                    spread: None,
                    expr: Box::new(Expr::Lit(Lit::Str(export.as_str().into()))),
                })
            })
            .collect(),
    })
}

#[derive(Clone, Copy)]
enum ImportMode<'a> {
    Require,
    Import,
    /// `import.defer()`, see [`SinglePatternMapping::create_import_defer`]
    ImportDefer(&'a DeferTargets),
}

/// Creates the context of a request with a dynamic part. It is given to the runtime as
/// flat `[key, module, ...]` entries, together with how the modules are loaded (see
/// `ModuleContextMode` in the runtime). A module is given by its id when it can be
/// loaded that way, as `undefined` when it is ignored, and otherwise as a function
/// that returns it, e.g. one that throws for a request that can't be resolved.
fn create_context(
    map: &OrderedAutoMap<RcStr, SinglePatternMapping>,
    key_expr: &Expr,
    import_mode: ImportMode,
) -> Expr {
    // Every module of a context is resolved the same way, so they are either all
    // loaded by their module ids or all by the ids of their async loaders.
    let mode = match import_mode {
        ImportMode::Require => CONTEXT_MODE_REQUIRE,
        ImportMode::Import => {
            if map
                .values()
                .any(|entry| matches!(entry, SinglePatternMapping::ModuleLoader(_)))
            {
                CONTEXT_MODE_ASYNC_LOADER
            } else {
                CONTEXT_MODE_IMPORT
            }
        }
        // Every module is given as a function that imports it deferred
        ImportMode::ImportDefer(_) => CONTEXT_MODE_IMPORT,
    };

    let mut elems = Vec::with_capacity(map.len() * 2);
    for (key, entry) in map {
        let module = match (import_mode, mode, entry) {
            (_, _, SinglePatternMapping::Ignored | SinglePatternMapping::Dropped) => {
                quote!("undefined" as Expr)
            }
            (
                ImportMode::Require | ImportMode::Import,
                CONTEXT_MODE_REQUIRE | CONTEXT_MODE_IMPORT,
                SinglePatternMapping::Module(id),
            )
            | (
                ImportMode::Import,
                CONTEXT_MODE_ASYNC_LOADER,
                SinglePatternMapping::ModuleLoader(id),
            ) => module_id_to_lit(id),
            _ => quote!(
                "() => $module" as Expr,
                module: Expr = match import_mode {
                    ImportMode::Require => entry.create_require(Cow::Borrowed(key_expr)),
                    ImportMode::Import => entry.create_import(Cow::Borrowed(key_expr)),
                    ImportMode::ImportDefer(targets) => {
                        entry.create_import_defer(Cow::Borrowed(key_expr), targets)
                    }
                }
            ),
        };
        elems.push(Some(ExprOrSpread {
            spread: None,
            expr: Box::new(Expr::Lit(Lit::Str(key.as_str().into()))),
        }));
        elems.push(Some(ExprOrSpread {
            spread: None,
            expr: Box::new(module),
        }));
    }

    let mut args = vec![ExprOrSpread {
        spread: None,
        expr: Box::new(Expr::Array(ArrayLit {
            span: DUMMY_SP,
            elems,
        })),
    }];
    if mode != CONTEXT_MODE_REQUIRE {
        args.push(ExprOrSpread {
            spread: None,
            expr: Box::new(Lit::Num(f64::from(mode).into()).into()),
        });
    }
    Expr::Call(CallExpr {
        callee: Callee::Expr(Box::new(TURBOPACK_MODULE_CONTEXT.into())),
        args,
        span: DUMMY_SP,
        ..Default::default()
    })
}

// The values of `ModuleContextMode` in
// `turbopack/crates/turbopack-ecmascript-runtime/js/src/shared/runtime/runtime-utils.ts`,
// which must be kept in sync.
const CONTEXT_MODE_REQUIRE: u8 = 0;
const CONTEXT_MODE_IMPORT: u8 = 1;
const CONTEXT_MODE_ASYNC_LOADER: u8 = 2;

impl PatternMapping {
    pub fn create_id(&self, key_expr: Expr) -> Expr {
        match self {
            PatternMapping::Single(pm) => pm.create_id(Cow::Owned(key_expr)),
            PatternMapping::Map(map) => {
                let module_context = create_context(map, &key_expr, ImportMode::Require);

                quote!("$module_context.resolve($key)" as Expr,
                    module_context: Expr = module_context,
                    key: Expr = key_expr
                )
            }
        }
    }

    pub fn create_require(&self, key_expr: Expr) -> Expr {
        match self {
            PatternMapping::Single(pm) => pm.create_require(Cow::Owned(key_expr)),
            PatternMapping::Map(map) => {
                let module_context = create_context(map, &key_expr, ImportMode::Require);

                quote!("$module_context($key)" as Expr,
                    module_context: Expr = module_context,
                    key: Expr = key_expr
                )
            }
        }
    }

    pub fn create_import(&self, key_expr: Expr) -> Expr {
        match self {
            PatternMapping::Single(pm) => pm.create_import(Cow::Owned(key_expr)),
            PatternMapping::Map(map) => {
                let module_context = create_context(map, &key_expr, ImportMode::Import);

                quote!("$module_context.import($key)" as Expr,
                    module_context: Expr = module_context,
                    key: Expr = key_expr
                )
            }
        }
    }

    /// `import.defer(...)`. For a dynamic request (mapping to multiple modules), every module of
    /// the context is imported with [`SinglePatternMapping::create_import_defer`].
    pub fn create_import_defer(&self, key_expr: Expr, targets: &DeferTargets) -> Expr {
        match self {
            PatternMapping::Single(pm) => pm.create_import_defer(Cow::Owned(key_expr), targets),
            PatternMapping::Map(map) => {
                let module_context =
                    create_context(map, &key_expr, ImportMode::ImportDefer(targets));

                quote!("$module_context.import($key)" as Expr,
                    module_context: Expr = module_context,
                    key: Expr = key_expr
                )
            }
        }
    }
}

async fn to_single_pattern_mapping(
    origin: Vc<Box<dyn ResolveOrigin>>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    resolve_item: &ModuleResolveResultItem,
    primary: &[(turbopack_core::resolve::RequestKey, ModuleResolveResultItem)],
    resolve_type: ResolveType,
    dropped_targets: Option<&FxHashSet<ResolvedVc<Box<dyn Module>>>>,
) -> Result<SinglePatternMapping> {
    let module = match resolve_item {
        ModuleResolveResultItem::Module(module) => *module,
        ModuleResolveResultItem::External { name: s, ty, .. } => {
            return Ok(SinglePatternMapping::External(s.clone(), *ty));
        }
        ModuleResolveResultItem::Ignore => return Ok(SinglePatternMapping::Ignored),
        ModuleResolveResultItem::Unknown { source, import } => {
            emit_unknown_module_type_error(**source, *import).await?;
            return Ok(SinglePatternMapping::Unresolvable(
                "unknown module type".to_string(),
            ));
        }
        ModuleResolveResultItem::Error(issue) => {
            return Ok(SinglePatternMapping::Unresolvable(
                issue
                    .into_trait_ref()
                    .await?
                    .title()
                    .await?
                    .to_unstyled_string(),
            ));
        }
        ModuleResolveResultItem::Duplicate(first) => {
            return Box::pin(to_single_pattern_mapping(
                origin,
                chunking_context,
                &primary[*first].1,
                primary,
                resolve_type,
                dropped_targets,
            ))
            .await;
        }
        // `false` alias — no backing asset, produces the same empty-stub code as Ignored.
        ModuleResolveResultItem::Empty => return Ok(SinglePatternMapping::Ignored),
        ModuleResolveResultItem::Custom(_) => {
            // TODO implement mapping
            CodeGenerationIssue {
                severity: IssueSeverity::Bug,
                title: StyledString::Text(rcstr!(
                    "pattern mapping is not implemented for this result"
                ))
                .resolved_cell(),
                message: StyledString::Text(
                    format!(
                        "the reference resolves to a non-trivial result, which is not supported \
                         yet: {resolve_item:?}"
                    )
                    .into(),
                )
                .resolved_cell(),
                path: origin.into_trait_ref().await?.origin_path(),
                source: None,
            }
            .resolved_cell()
            .emit();
            return Ok(SinglePatternMapping::Invalid);
        }
    };
    // The module graph dropped the edge to this target, so it has no chunk item to point at.
    if dropped_targets.is_some_and(|dropped| dropped.contains(&module)) {
        return Ok(SinglePatternMapping::Dropped);
    }
    if let Some(chunkable) = ResolvedVc::try_downcast::<Box<dyn ChunkableModule>>(module) {
        match resolve_type {
            ResolveType::AsyncChunkLoader => {
                let ident = chunking_context.async_loader_chunk_item_ident(*chunkable);
                let loader_id = chunking_context
                    .chunk_item_id_strategy()
                    .await?
                    .get_id_from_ident(ident)
                    .await?;
                return Ok(SinglePatternMapping::ModuleLoader(loader_id));
            }
            ResolveType::WorkerLoader(worker_type) => {
                let ident =
                    chunking_context.worker_loader_chunk_item_ident(*chunkable, worker_type);
                let loader_id = chunking_context
                    .chunk_item_id_strategy()
                    .await?
                    .get_id_from_ident(ident)
                    .await?;
                return Ok(SinglePatternMapping::ModuleLoader(loader_id));
            }
            ResolveType::ChunkItem => {
                let item_id = chunkable.chunk_item_id(chunking_context).await?;
                return Ok(SinglePatternMapping::Module(item_id));
            }
        }
    }
    CodeGenerationIssue {
        severity: IssueSeverity::Error,
        title: StyledString::Text(rcstr!("non-ecmascript placeable asset")).resolved_cell(),
        message: StyledString::Text(
            format!(
                "{} is not placeable in ESM chunks, so it doesn't have a module id and can't be \
                 imported here. Only modules that are compiled to JavaScript can be imported.",
                module.ident().to_string().await?
            )
            .into(),
        )
        .resolved_cell(),
        path: origin.into_trait_ref().await?.origin_path(),
        source: None,
    }
    .resolved_cell()
    .emit();
    Ok(SinglePatternMapping::Invalid)
}

#[turbo_tasks::value_impl]
impl PatternMapping {
    /// Resolves a request into a pattern mapping.
    // NOTE(alexkirsz) I would rather have used `resolve` here but it's already reserved by the Vc
    // impl.
    #[turbo_tasks::function]
    pub async fn resolve_request(
        request: Vc<Request>,
        origin: Vc<Box<dyn ResolveOrigin>>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        resolve_result: Vc<ModuleResolveResult>,
        resolve_type: ResolveType,
        reference: Option<ResolvedVc<Box<dyn ModuleReference>>>,
    ) -> Result<Vc<PatternMapping>> {
        let result = resolve_result.await?;
        // Targets of this reference that were dropped from the module graph as unused. A keyed
        // read, so this only depends on the entry for this reference, not on the whole map.
        let dropped_targets = match reference {
            Some(reference) => chunking_context.unused_references().get(&reference).await?,
            None => None,
        };
        let dropped_targets = dropped_targets.as_deref();
        match result.primary.len() {
            0 => Ok(PatternMapping::Single(SinglePatternMapping::Unresolvable(
                request_to_string(request).await?.to_string(),
            ))
            .cell()),
            1 if !request.request_pattern().await?.has_dynamic_parts() => {
                let resolve_item = &result.primary.first().unwrap().1;
                let single_pattern_mapping = to_single_pattern_mapping(
                    origin,
                    chunking_context,
                    resolve_item,
                    &result.primary,
                    resolve_type,
                    dropped_targets,
                )
                .await?;
                Ok(PatternMapping::Single(single_pattern_mapping).cell())
            }
            _ => {
                let primary = &result.primary;
                let mut set = HashSet::new();
                let items: Vec<(RcStr, &ModuleResolveResultItem)> = primary
                    .iter()
                    .filter_map(|(k, v)| {
                        let request = k.request.as_ref()?;
                        set.insert(request).then(|| (request.clone(), v))
                    })
                    .collect();
                let map = items
                    .into_iter()
                    .map(async |(k, v)| {
                        let single_pattern_mapping = to_single_pattern_mapping(
                            origin,
                            chunking_context,
                            v,
                            primary,
                            resolve_type,
                            dropped_targets,
                        )
                        .await?;
                        Ok((k, single_pattern_mapping))
                    })
                    .try_join()
                    .await?;
                // The requests are unique: duplicates were filtered out above.
                let map = OrderedAutoMap::from_unique_iterator(map);
                Ok(PatternMapping::Map(map).cell())
            }
        }
    }
}
