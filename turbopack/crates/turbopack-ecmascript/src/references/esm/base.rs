use anyhow::{Result, bail};
use async_trait::async_trait;
use bincode::{Decode, Encode};
use either::Either;
use rustc_hash::FxHashSet;
use strsim::jaro;
use swc_core::{
    common::{
        BytePos, DUMMY_SP, Span, SyntaxContext,
        source_map::{PURE_SP, SmallPos},
    },
    ecma::ast::{
        ComputedPropName, Decl, Expr, ExprStmt, Ident, Lit, MemberExpr, MemberProp, Number,
        SeqExpr, Stmt, Str,
    },
    quote,
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    NonLocalValue, ResolvedVc, ValueToString, Vc, debug::ValueDebugFormat, turbobail,
};
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    chunk::{ChunkingContext, ChunkingType, ModuleChunkItemIdExt, ModuleId},
    issue::{
        Issue, IssueExt, IssueSeverity, IssueSource, IssueStage, StyledString,
        analyze::AnalyzeIssue, code_gen::CodeGenerationIssue,
    },
    loader::{ResolvedWebpackLoaderItem, WebpackLoaderItem},
    module::{Module, ModuleSideEffects},
    module_graph::binding_usage_info::ModuleExportUsageInfo,
    reference::ModuleReference,
    reference_type::{EcmaScriptModulesReferenceSubType, ReferenceType, TurbopackUseAttributes},
    resolve::{
        BindingUsage, ExportUsage, ExternalType, ImportUsage, ModulePart, ModuleResolveResult,
        ModuleResolveResultItem, RequestKey, ResolveErrorMode,
        origin::{ResolveOrigin, ResolveOriginExt},
        parse::Request,
        resolve,
    },
    source::Source,
};
use turbopack_resolve::ecmascript::esm_resolve;

use crate::{
    EcmascriptAnalyzable, EcmascriptModuleAsset, EcmascriptParsable, ScopeHoistingContext,
    analyzer::imports::{ImportAnnotations, ImportedSymbol},
    chunk::{EcmascriptChunkPlaceable, EcmascriptExports},
    code_gen::{CodeGeneration, CodeGenerationHoistedStmt, HoistedStmtKey},
    export::Liveness,
    magic_identifier,
    module_fragments::{TURBOPACK_PART_IMPORT_SOURCE, part::module::EcmascriptModulePartAsset},
    parse::ParseResult,
    references::{
        esm::{
            EsmExport,
            export::{SubsumedImports, all_known_export_names, is_export_missing},
            mangle::generated_export_key,
        },
        util::{SpecifiedChunkingType, throw_module_not_found_expr},
    },
    runtime_functions::{
        TURBOPACK_EVALUATE, TURBOPACK_EXTERNAL_IMPORT, TURBOPACK_EXTERNAL_REQUIRE,
        TURBOPACK_IMPORT, TURBOPACK_LINK,
    },
    utils::module_id_to_lit,
};

#[derive(PartialEq, Eq)]
pub enum ReferencedAsset {
    Some(ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>),
    External(RcStr, ExternalType),
    /// The request resolved to a module that can't be placed in an ECMAScript
    /// chunk (e.g. a stylesheet or a raw module), so it has no bindings to
    /// import. Importing it for its side effects is fine, reading a binding off
    /// it is not.
    NonPlaceable(ResolvedVc<Box<dyn Module>>),
    None,
    /// The module was aliased to `false`, resolving to an empty module.
    Empty,
    Unresolvable,
}

#[derive(Clone, Debug)]
pub enum ReferencedAssetIdent {
    /// The given export (or namespace) is a local binding in the current scope hoisting group.
    LocalBinding {
        ident: RcStr,
        ctxt: SyntaxContext,
        liveness: Liveness,
    },
    /// The given export (or namespace) should be imported and accessed as `export` on the
    /// `import_source.namespace_ident()` variable.
    Module {
        ctxt: Option<SyntaxContext>,
        export: Option<RcStr>,
        /// What to import to populate the variable that will hold the imported namespace.
        ///
        /// When the ident was resolved through a re-export chain (e.g. `export * as X from
        /// './inner'`), this is the final module in that chain, not the directly referenced
        /// asset.
        import_source: ImportSource,
    },
}

/// The source to import when initializing a `ReferencedAssetIdent::Module` variable.
#[derive(Clone, Debug)]
pub enum ImportSource {
    /// Import an in-graph module.
    Module {
        asset: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
        /// The name of the variable that should hold the imported namespace.
        namespace_ident: String,
    },
    /// Import an external dependency. The emitting site decides between
    /// `__turbopack_external_import` and `__turbopack_external_require` based on its own
    /// `import_externals` flag.
    External {
        request: RcStr,
        ty: ExternalType,
        /// The name of the variable that should hold the imported namespace.
        namespace_ident: String,
    },
}

impl ImportSource {
    async fn new_module(
        asset: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
    ) -> Result<Self> {
        Ok(ImportSource::Module {
            asset,
            namespace_ident: ReferencedAsset::get_ident_from_placeable(*asset, chunking_context)
                .await?,
        })
    }

    fn new_external(request: RcStr, ty: ExternalType) -> Self {
        let namespace_ident = magic_identifier::mangle(&format!("{ty} external {request}"));
        ImportSource::External {
            request,
            ty,
            namespace_ident,
        }
    }

    /// The name of the variable that should hold the imported namespace.
    pub fn namespace_ident(&self) -> &str {
        match self {
            ImportSource::Module {
                namespace_ident, ..
            }
            | ImportSource::External {
                namespace_ident, ..
            } => namespace_ident,
        }
    }

    /// Like [`ImportSource::namespace_ident`], but takes ownership of the name.
    pub fn into_namespace_ident(self) -> String {
        match self {
            ImportSource::Module {
                namespace_ident, ..
            }
            | ImportSource::External {
                namespace_ident, ..
            } => namespace_ident,
        }
    }
}

impl ReferencedAssetIdent {
    pub fn into_module_namespace_ident(self) -> Option<(String, Option<SyntaxContext>)> {
        match self {
            ReferencedAssetIdent::Module {
                import_source,
                ctxt,
                ..
            } => Some((import_source.into_namespace_ident(), ctxt)),
            ReferencedAssetIdent::LocalBinding { .. } => None,
        }
    }

    pub fn as_expr_individual(&self, span: Span) -> Either<Ident, MemberExpr> {
        match self {
            ReferencedAssetIdent::LocalBinding {
                ident,
                ctxt,
                liveness: _,
            } => Either::Left(Ident::new(ident.as_str().into(), span, *ctxt)),
            ReferencedAssetIdent::Module {
                ctxt,
                export,
                import_source,
            } => {
                let namespace_ident = import_source.namespace_ident();
                if let Some(export) = export {
                    Either::Right(MemberExpr {
                        span,
                        obj: Box::new(Expr::Ident(Ident::new(
                            namespace_ident.into(),
                            DUMMY_SP,
                            ctxt.unwrap_or_default(),
                        ))),
                        prop: MemberProp::Computed(ComputedPropName {
                            span: DUMMY_SP,
                            expr: Box::new(Expr::Lit(Lit::Str(Str {
                                span: DUMMY_SP,
                                value: export.as_str().into(),
                                raw: None,
                            }))),
                        }),
                    })
                } else {
                    Either::Left(Ident::new(
                        namespace_ident.into(),
                        span,
                        ctxt.unwrap_or_default(),
                    ))
                }
            }
        }
    }
    pub fn as_expr(&self, span: Span, is_callee: bool) -> Expr {
        match self.as_expr_individual(span) {
            Either::Left(ident) => ident.into(),
            Either::Right(member) => {
                if is_callee {
                    Expr::Seq(SeqExpr {
                        exprs: vec![
                            Box::new(Expr::Lit(Lit::Num(Number {
                                span: DUMMY_SP,
                                value: 0.0,
                                raw: None,
                            }))),
                            Box::new(member.into()),
                        ],
                        span: DUMMY_SP,
                    })
                } else {
                    member.into()
                }
            }
        }
    }
}

impl ReferencedAsset {
    pub async fn get_ident(
        &self,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        export: Option<RcStr>,
        scope_hoisting_context: ScopeHoistingContext<'_>,
    ) -> Result<Option<ReferencedAssetIdent>> {
        self.get_ident_inner(chunking_context, export, scope_hoisting_context, None)
            .await
    }

    async fn get_ident_inner(
        &self,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        export: Option<RcStr>,
        scope_hoisting_context: ScopeHoistingContext<'_>,
        initial: Option<&ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>>,
    ) -> Result<Option<ReferencedAssetIdent>> {
        Ok(match self {
            ReferencedAsset::Some(asset) => {
                if let Some(ctxt) = scope_hoisting_context.get_module_syntax_context(*asset)
                    && let Some(export) = &export
                    && let EcmascriptExports::EsmExports(exports) = *asset.get_exports().await?
                {
                    let exports = exports.expand_exports(ModuleExportUsageInfo::all()).await?;
                    let esm_export = exports.exports.get(export);
                    match esm_export {
                        Some(EsmExport::LocalBinding(binding)) => {
                            // A local binding in a module that is merged in the same group. Use the
                            // export name as identifier, it will be replaced with the actual
                            // variable name during AST merging.
                            return Ok(Some(ReferencedAssetIdent::LocalBinding {
                                ident: export.clone(),
                                ctxt,
                                liveness: binding.liveness,
                            }));
                        }
                        Some(b @ EsmExport::ImportedBinding(esm_ref, _, _))
                        | Some(b @ EsmExport::ImportedNamespace(esm_ref)) => {
                            let imported = if let EsmExport::ImportedBinding(_, export, _) = b {
                                Some(export.clone())
                            } else {
                                None
                            };

                            let referenced_asset = ReferencedAsset::from_resolve_result(
                                esm_ref.resolve_reference().await?,
                            )
                            .await?;

                            if let Some(&initial) = initial
                                && referenced_asset == ReferencedAsset::Some(initial)
                            {
                                // `initial` reexports from `asset` reexports from
                                // `referenced_asset` (which is `initial`)
                                CircularReExport {
                                    export: export.clone(),
                                    import: imported.clone(),
                                    module: *asset,
                                    module_cycle: initial,
                                }
                                .resolved_cell()
                                .emit();
                                return Ok(None);
                            }

                            // If the target module is still in the same group, we can
                            // refer it locally, otherwise it will be imported
                            return Ok(
                                match Box::pin(referenced_asset.get_ident_inner(
                                    chunking_context,
                                    imported,
                                    scope_hoisting_context,
                                    Some(asset),
                                ))
                                .await?
                                {
                                    Some(ReferencedAssetIdent::Module {
                                        // Overwrite the context. This import isn't
                                        // inserted in the module that uses the import,
                                        // but in the module containing the reexport
                                        ctxt: None,
                                        export,
                                        import_source,
                                    }) => Some(ReferencedAssetIdent::Module {
                                        ctxt: Some(ctxt),
                                        export,
                                        import_source,
                                    }),
                                    ident => ident,
                                },
                            );
                        }
                        Some(EsmExport::Error) => {
                            // The export has failed to resolve. The module is merged into this
                            // scope hoisting group, so it might not have a module factory that
                            // could be imported. There is nothing to bind to, so the binding
                            // evaluates to `undefined`.
                            return Ok(None);
                        }
                        None if exports.dynamic_exports.is_empty() => {
                            // The export is statically known to not exist. The module is merged
                            // into this scope hoisting group, so it might not have a module
                            // factory that could be imported. There is nothing to bind to, so the
                            // binding evaluates to `undefined`.
                            return Ok(None);
                        }
                        None => {
                            // Export not found, this is some dynamic (CJS) (re)export situation.
                        }
                    }
                }

                let import_source = ImportSource::new_module(*asset, chunking_context).await?;
                Some(ReferencedAssetIdent::Module {
                    ctxt: None,
                    // The target module may emit its exports under shortened keys. This is the
                    // only place a cross-module export access is materialized, and it resolves
                    // the same map the producing module uses (see
                    // `EsmExports::code_generation`), so the two always agree.
                    export: match &export {
                        Some(export) => {
                            Some(generated_export_key(*asset, chunking_context, export).await?)
                        }
                        None => None,
                    },
                    import_source,
                })
            }
            ReferencedAsset::External(request, ty) => Some(ReferencedAssetIdent::Module {
                ctxt: None,
                export,
                import_source: ImportSource::new_external(request.clone(), *ty),
            }),
            ReferencedAsset::NonPlaceable(module) => {
                // The module exists but has no ECMAScript bindings, so there is
                // nothing this identifier could refer to. Report it instead of
                // silently evaluating to `undefined`.
                CodeGenerationIssue {
                    severity: IssueSeverity::Error,
                    title: StyledString::Text(rcstr!("non-ecmascript placeable asset"))
                        .resolved_cell(),
                    message: StyledString::Text(
                        format!(
                            "{} has no ECMAScript exports, so {} can't be read from it. It can \
                             only be imported for its side effects.",
                            module.ident().to_string().await?,
                            match &export {
                                Some(export) => format!("the export {export:?}"),
                                None => "a namespace".to_string(),
                            }
                        )
                        .into(),
                    )
                    .resolved_cell(),
                    path: module.ident().await?.path.clone(),
                    source: None,
                }
                .resolved_cell()
                .emit();
                None
            }
            ReferencedAsset::None | ReferencedAsset::Empty | ReferencedAsset::Unresolvable => None,
        })
    }

    pub(crate) async fn get_ident_from_placeable(
        asset: Vc<Box<dyn EcmascriptChunkPlaceable>>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
    ) -> Result<String> {
        Ok(magic_identifier::mangle(
            &Self::get_namespace_description_from_placeable(asset, chunking_context).await?,
        ))
    }

    /// The unmangled description of an imported module's namespace, `imported module {id}`.
    ///
    /// This is what [`Self::get_ident_from_placeable`] mangles. It is also the uniquifying part of
    /// a captured binding's name, so that both are derived from the same source.
    pub(crate) async fn get_namespace_description_from_placeable(
        asset: Vc<Box<dyn EcmascriptChunkPlaceable>>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
    ) -> Result<String> {
        let id = asset.chunk_item_id(chunking_context).await?;
        // There are a number of places in `next` that match on this prefix.
        // See `packages/next/src/shared/lib/magic-identifier.ts`
        Ok(format!("imported module {id}"))
    }
}

/// Whether an imported export can be safely captured in a local value binding, see
/// [`can_capture_export_value`].
pub struct ExportCapture {
    /// The name of the local the export can be read into once instead of at every use, or `None`
    /// when it cannot be captured.
    ///
    /// The name comes from the module that defines the binding and its export name there, so it
    /// is unique to the value: the same name always holds the same value, whichever namespace or
    /// re-export it was read through. That is what lets the local be declared without a syntax
    /// context, even when scope hoisting puts several modules in one scope. It can surface in the
    /// error overlay, so it names the import rather than hashing it.
    pub value_binding_name: Option<RcStr>,
    /// Whether calling the export could observe `this`. Conservatively true.
    pub maybe_uses_this: bool,
}

impl ExportCapture {
    /// Nothing is known about the export, so it must be read through the namespace and called
    /// with it as the receiver.
    fn unknown() -> Self {
        ExportCapture {
            value_binding_name: None,
            maybe_uses_this: true,
        }
    }
}

/// Whether `export` of `module` can be captured into a local value binding, and whether calling it
/// could observe `this`.
///
/// `module` is where the import points. The whole-graph export usage analysis has already followed
/// its re-exports to the binding each export forwards, see
/// [`ModuleExportUsage::capturable_exports`]. `namespace_module` is the module whose namespace the
/// capture reads, which is the one that must have finished evaluating before the capture runs. The
/// two differ when scope hoisting has already resolved part of a re-export chain.
///
/// [`ModuleExportUsage::capturable_exports`]: turbopack_core::module_graph::binding_usage_info::ModuleExportUsage::capturable_exports
pub(crate) async fn can_capture_export_value(
    namespace_module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    export: RcStr,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<ExportCapture> {
    let export_usage = chunking_context
        .module_export_usage(*ResolvedVc::upcast(module))
        .await?;
    // Anything the analysis could not follow to a constant binding, or where it did not run, says
    // nothing about the value, so stay conservative on both questions.
    let Some(capturable) = export_usage.capturable_exports.await?.get(&export).cloned() else {
        return Ok(ExportCapture::unknown());
    };
    let Some(origin_module) =
        ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(capturable.origin_module)
    else {
        return Ok(ExportCapture::unknown());
    };

    let is_circuit_breaker = if namespace_module == module {
        export_usage.is_circuit_breaker
    } else {
        chunking_context
            .module_export_usage(*ResolvedVc::upcast(namespace_module))
            .await?
            .is_circuit_breaker
    };
    if is_circuit_breaker {
        return Ok(ExportCapture::unknown());
    }
    let value_binding_name = {
        let source = ReferencedAsset::get_namespace_description_from_placeable(
            *origin_module,
            chunking_context,
        )
        .await?;
        let origin_export = &capturable.origin_export;
        magic_identifier::mangle(&format!("imported binding {origin_export} from {source}")).into()
    };
    Ok(ExportCapture {
        value_binding_name: Some(value_binding_name),
        maybe_uses_this: capturable.maybe_uses_this,
    })
}

impl ReferencedAsset {
    pub async fn from_resolve_result(resolve_result: Vc<ModuleResolveResult>) -> Result<Self> {
        // TODO handle multiple keyed results
        let result = resolve_result.await?;
        if result.is_unresolvable() {
            return Ok(ReferencedAsset::Unresolvable);
        }
        let mut non_placeable = None;
        for (_, result) in result.primary.iter() {
            match result {
                ModuleResolveResultItem::External {
                    name: request, ty, ..
                } => {
                    return Ok(ReferencedAsset::External(request.clone(), *ty));
                }
                ModuleResolveResultItem::Module(module) => {
                    if let Some(placeable) =
                        ResolvedVc::try_downcast::<Box<dyn EcmascriptChunkPlaceable>>(*module)
                    {
                        return Ok(ReferencedAsset::Some(placeable));
                    }
                    non_placeable = non_placeable.or(Some(*module));
                }
                ModuleResolveResultItem::Empty => {
                    return Ok(ReferencedAsset::Empty);
                }
                // TODO ignore should probably be handled differently
                _ => {}
            }
        }
        Ok(match non_placeable {
            Some(module) => ReferencedAsset::NonPlaceable(module),
            None => ReferencedAsset::None,
        })
    }
}

#[turbo_tasks::value(transparent)]
pub struct EsmAssetReferences(Box<[ResolvedVc<EsmAssetReference>]>);

#[turbo_tasks::value(shared)]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("import {request}")]
pub struct EsmAssetReference {
    pub module: ResolvedVc<EcmascriptModuleAsset>,
    /// The resolve origin, with any annotation-driven transition already applied at construction.
    pub origin: ResolvedVc<Box<dyn ResolveOrigin>>,
    // Request is a string to avoid eagerly parsing into a `Request` VC
    pub request: RcStr,
    pub issue_source: IssueSource,
    pub export_name: Option<ModulePart>,
    pub import_usage: ImportUsage,
    pub import_externals: bool,
    pub module_fragments_enabled: bool,
    pub is_pure_import: bool,
    /// Rarely-present, slightly-large fields (import-annotation overrides and a resolve override),
    /// boxed off the common path so the typical reference stays small. `None` whenever every field
    /// would be empty.
    extras: Option<Box<EsmReferenceExtras>>,
}

/// Construction options for an [`EsmAssetReference`].
///
/// The module, origin, and request stay as constructor arguments because they identify the
/// reference. The remaining behavior is named here so call sites don't depend on argument order.
pub struct EsmAssetReferenceOptions {
    pub issue_source: IssueSource,
    pub annotations: Option<ImportAnnotations>,
    pub export_name: Option<ModulePart>,
    pub import_usage: ImportUsage,
    pub import_externals: bool,
    pub module_fragments_enabled: bool,
    /// Explicit export-usage passthrough mode for syntax-driven forwarding. `Some(false)` forwards
    /// used names without exposing the target namespace's original property names.
    pub export_usage_passthrough: Option<bool>,
    /// An internal part imported only to preserve evaluation order, without reading its exports.
    pub evaluation_only: bool,
    /// The named binding read from an internal fragment, rather than its namespace.
    pub internal_binding: Option<RcStr>,
    pub resolve_override: Option<ResolvedVc<Box<dyn Module>>>,
}

/// Optional extra state for an [`EsmAssetReference`] that is rarely present: the few values
/// extracted from `ImportAnnotations` (the full `ImportAnnotations` — a `BTreeMap` plus several
/// `Option`s — is not retained) plus a `resolve_override` from matched inner assets.
#[derive(
    Clone, Default, PartialEq, Eq, Hash, Debug, ValueDebugFormat, NonLocalValue, Encode, Decode,
)]
struct EsmReferenceExtras {
    /// `turbopackLoader` configuration (drives `ImportWithTurbopackUse`).
    turbopack_loader: Option<WebpackLoaderItem>,
    /// `turbopackAs` rename configuration (drives `ImportWithTurbopackUse`, also without a
    /// loader).
    turbopack_rename_as: Option<RcStr>,
    /// `turbopackModuleType` override (drives `ImportWithTurbopackUse`, also without a loader;
    /// distinct from the `with { type: ... }` attribute).
    turbopack_module_type: Option<RcStr>,
    /// The `with { type: ... }` attribute (drives `ImportWithType`).
    module_type: Option<RcStr>,
    /// The chunking-type annotation (drives `chunking_type`).
    chunking_type: Option<SpecifiedChunkingType>,
    /// Whether the importing module's used exports should be forwarded to the target. The boolean
    /// records whether this edge itself exposes the target namespace's original property names.
    export_usage_passthrough: Option<bool>,
    /// The target is an internal module fragment imported only to run it before this one
    /// (reported as a required `ExportUsage::Evaluation`, see `BindingUsage::required`).
    evaluation_only: bool,
    /// The single binding this edge reads from an internal module fragment or the `exports`
    /// fragment (reported as `ExportUsage::Named`).
    internal_binding: Option<RcStr>,
    /// A module to resolve to directly, bypassing resolution (from a matched inner asset).
    resolve_override: Option<ResolvedVc<Box<dyn Module>>>,
}

fn merge_export_usage_passthrough(
    explicit: Option<bool>,
    annotation_passthrough: bool,
) -> Option<bool> {
    // An annotation is an explicit request to expose the namespace's original names, so it must
    // not be weakened by a syntax-driven passthrough mode on the same reference.
    annotation_passthrough.then_some(true).or(explicit)
}

impl EsmReferenceExtras {
    /// Builds the extras from import annotations and a resolve override, returning `None` (rather
    /// than an all-empty box) when nothing relevant is present — the common case.
    fn new(
        annotations: Option<&ImportAnnotations>,
        export_usage_passthrough: Option<bool>,
        evaluation_only: bool,
        internal_binding: Option<RcStr>,
        resolve_override: Option<ResolvedVc<Box<dyn Module>>>,
    ) -> Option<Box<Self>> {
        let extras = EsmReferenceExtras {
            turbopack_loader: annotations.and_then(|a| a.turbopack_loader().cloned()),
            turbopack_rename_as: annotations.and_then(|a| a.turbopack_rename_as().cloned()),
            turbopack_module_type: annotations.and_then(|a| a.turbopack_module_type().cloned()),
            module_type: annotations
                .and_then(|a| a.module_type())
                .map(|m| RcStr::from(&*m.to_string_lossy())),
            chunking_type: annotations.and_then(|a| a.chunking_type()),
            export_usage_passthrough: merge_export_usage_passthrough(
                export_usage_passthrough,
                annotations.is_some_and(|a| a.export_usage_passthrough()),
            ),
            evaluation_only,
            internal_binding,
            resolve_override,
        };
        (extras != EsmReferenceExtras::default()).then(|| Box::new(extras))
    }
}

#[cfg(test)]
mod tests {
    use super::merge_export_usage_passthrough;

    #[test]
    fn annotation_passthrough_cannot_be_weakened() {
        assert_eq!(merge_export_usage_passthrough(None, false), None);
        assert_eq!(
            merge_export_usage_passthrough(Some(false), false),
            Some(false)
        );
        assert_eq!(
            merge_export_usage_passthrough(Some(true), false),
            Some(true)
        );
        assert_eq!(merge_export_usage_passthrough(None, true), Some(true));
        assert_eq!(
            merge_export_usage_passthrough(Some(false), true),
            Some(true)
        );
        assert_eq!(merge_export_usage_passthrough(Some(true), true), Some(true));
    }
}

impl EsmAssetReference {
    async fn new_inner(
        module: ResolvedVc<EcmascriptModuleAsset>,
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        request: RcStr,
        options: EsmAssetReferenceOptions,
        is_pure_import: bool,
    ) -> Result<Self> {
        let EsmAssetReferenceOptions {
            issue_source,
            annotations,
            export_name,
            import_usage,
            import_externals,
            module_fragments_enabled,
            export_usage_passthrough,
            evaluation_only,
            internal_binding,
            resolve_override,
        } = options;

        // Apply any annotation-driven transition eagerly so the stored origin is final and the
        // `annotations` don't need to be retained on the reference.
        let origin = if let Some(transition) = annotations.as_ref().and_then(|a| a.transition()) {
            origin
                .with_transition(transition.into())
                .await?
                .to_resolved()
                .await?
        } else {
            origin
        };
        Ok(EsmAssetReference {
            module,
            origin,
            request,
            issue_source,
            export_name,
            import_usage,
            import_externals,
            module_fragments_enabled,
            is_pure_import,
            extras: EsmReferenceExtras::new(
                annotations.as_ref(),
                export_usage_passthrough,
                evaluation_only,
                internal_binding,
                resolve_override,
            ),
        })
    }

    pub async fn new(
        module: ResolvedVc<EcmascriptModuleAsset>,
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        request: RcStr,
        options: EsmAssetReferenceOptions,
    ) -> Result<Self> {
        Self::new_inner(
            module, origin, request, options, /* is_pure_import */ false,
        )
        .await
    }

    pub async fn new_pure(
        module: ResolvedVc<EcmascriptModuleAsset>,
        origin: ResolvedVc<Box<dyn ResolveOrigin>>,
        request: RcStr,
        options: EsmAssetReferenceOptions,
    ) -> Result<Self> {
        Self::new_inner(
            module, origin, request, options, /* is_pure_import */ true,
        )
        .await
    }

    pub fn has_internal_binding(&self) -> bool {
        self.extras
            .as_deref()
            .is_some_and(|e| e.internal_binding.is_some())
    }

    /// Builds a copy of this reference for a single resolved namespace export
    /// (`import * as ns from 'foo'; ns.bar` → behave like `import { bar } from 'foo'`).
    ///
    /// Reuses the already-transitioned `origin` and the `extras` (annotation values + resolve
    /// override), overriding only the `export_name`. Stays synchronous (no transition / annotation
    /// re-extraction) so it can be called from the synchronous namespace-rewrite path.
    pub fn rewrite_for_export(&self, export_name: ModulePart) -> Self {
        EsmAssetReference {
            module: self.module,
            origin: self.origin,
            request: self.request.clone(),
            issue_source: self.issue_source,
            export_name: Some(export_name),
            // TODO this is correct, but an overapproximation. We should have individual
            // import_usage data for each export. This would be fixed by moving this
            // logic earlier.
            import_usage: self.import_usage.clone(),
            import_externals: self.import_externals,
            module_fragments_enabled: self.module_fragments_enabled,
            is_pure_import: self.is_pure_import,
            extras: self.extras.clone(),
        }
    }

    pub(crate) async fn get_referenced_asset(self: Vc<Self>) -> Result<ReferencedAsset> {
        ReferencedAsset::from_resolve_result(self.resolve_reference().await?).await
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for EsmAssetReference {
    #[turbo_tasks::plain_function]
    async fn resolve_reference(&self) -> Result<Vc<ModuleResolveResult>> {
        let extras = self.extras.as_deref();
        if let Some(resolved) = extras.and_then(|e| e.resolve_override) {
            return Ok(*ModuleResolveResult::module(resolved));
        }
        let ty = if let Some(extras) = extras
            && (extras.turbopack_loader.is_some()
                || extras.turbopack_rename_as.is_some()
                || extras.turbopack_module_type.is_some())
        {
            let loader = if let Some(loader) = &extras.turbopack_loader {
                // Resolve the loader path relative to the importing file
                let origin_ref = self.origin.into_trait_ref().await?;
                let origin_path = origin_ref.origin_path();
                let loader_request = Request::parse(loader.loader.clone().into());
                let resolved = resolve(
                    origin_path.parent(),
                    ReferenceType::Loader,
                    loader_request,
                    origin_ref.resolve_options(),
                )
                .await?;
                let loader_fs_path = if let Some(source) = resolved.await?.first_source() {
                    source.ident().await?.path.clone()
                } else {
                    bail!("Unable to resolve turbopackLoader '{}'", loader.loader);
                };
                Some(ResolvedWebpackLoaderItem {
                    loader: loader_fs_path,
                    options: loader.options.clone(),
                })
            } else {
                None
            };

            // `turbopackModuleType` sets the module type directly, without matching the module
            // rules for the (renamed) file, so a `turbopackAs` rename would have no effect.
            let rename_as = if extras.turbopack_rename_as.is_some()
                && extras.turbopack_module_type.is_some()
            {
                AnalyzeIssue::new(
                    IssueSeverity::Error,
                    self.module.ident(),
                    rcstr!("turbopackAs and turbopackModuleType can't be combined"),
                    rcstr!(
                        "The turbopackModuleType import attribute sets the module type directly, \
                         so the turbopackAs rename has no effect. Remove one of them."
                    ),
                    None,
                    Some(self.issue_source),
                )
                .to_resolved()
                .await?
                .emit();
                None
            } else {
                extras.turbopack_rename_as.clone()
            };

            EcmaScriptModulesReferenceSubType::ImportWithTurbopackUse(Box::new(
                TurbopackUseAttributes {
                    loader,
                    rename_as,
                    module_type: extras.turbopack_module_type.clone(),
                },
            ))
        } else if let Some(module_type) = extras.and_then(|e| e.module_type.as_ref()) {
            EcmaScriptModulesReferenceSubType::ImportWithType(module_type.clone())
        } else if let Some(part) = &self.export_name {
            EcmaScriptModulesReferenceSubType::ImportPart(part.clone())
        } else {
            EcmaScriptModulesReferenceSubType::Import
        };

        let request = Request::parse(self.request.clone().into());

        if self.module_fragments_enabled {
            if let Some(ModulePart::Evaluation) = &self.export_name
                && *self.module.side_effects().await? == ModuleSideEffects::SideEffectFree
            {
                return Ok(ModuleResolveResult {
                    primary: Box::new([(RequestKey::default(), ModuleResolveResultItem::Ignore)]),
                    affecting_sources: Default::default(),
                }
                .cell());
            }

            if let Request::Module { module, .. } = &*request.await?
                && module.is_match(TURBOPACK_PART_IMPORT_SOURCE)
            {
                if let Some(part) = &self.export_name {
                    return Ok(*ModuleResolveResult::module(ResolvedVc::upcast(
                        EcmascriptModulePartAsset::select_part(*self.module, part.clone())
                            .to_resolved()
                            .await?,
                    )));
                }
                bail!("export_name is required for part import")
            }
        }

        let result = esm_resolve(
            *self.origin,
            request,
            ty,
            ResolveErrorMode::Error,
            Some(self.issue_source),
        )
        .await?;

        if let Some(export_name) = self.export_name.as_ref().and_then(ModulePart::get_export) {
            for &module in result.await?.primary_modules().await?.iter() {
                if let Some(module) = ResolvedVc::try_downcast(module)
                    && *is_export_missing(*module, export_name.clone()).await?
                {
                    InvalidExport {
                        export: export_name.clone(),
                        module,
                        source: self.issue_source,
                        importing_module: self.module,
                        request: self.request.clone(),
                    }
                    .resolved_cell()
                    .emit();
                }
            }
        }

        Ok(result)
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        self.extras
            .as_deref()
            .and_then(|e| e.chunking_type)
            .map_or_else(
                || {
                    Some(ChunkingType::Parallel {
                        inherit_async: true,
                        hoisted: true,
                    })
                },
                |c| c.as_chunking_type(true, true),
            )
    }

    fn binding_usage(&self) -> BindingUsage {
        let export_usage_passthrough = self
            .extras
            .as_deref()
            .and_then(|extras| extras.export_usage_passthrough);
        let evaluation_only = self.extras.as_deref().is_some_and(|e| e.evaluation_only);
        BindingUsage {
            import: self.import_usage.clone(),
            export: match (&self.export_name, export_usage_passthrough) {
                // Evaluation references preserve their side-effect-only semantics even when the
                // corresponding import forwards export usage.
                (Some(ModulePart::Evaluation), _) => ExportUsage::Evaluation,
                _ if evaluation_only => ExportUsage::Evaluation,
                _ if let Some(binding) = self
                    .extras
                    .as_deref()
                    .and_then(|e| e.internal_binding.as_ref()) =>
                {
                    ExportUsage::Named(binding.clone())
                }
                (_, Some(namespace_object_may_escape)) => ExportUsage::Passthrough {
                    namespace_object_may_escape,
                },
                (
                    Some(
                        ModulePart::Export(export_name)
                        | ModulePart::PartialExport {
                            export: export_name,
                            ..
                        },
                    ),
                    _,
                ) => {
                    // Until resolution proves a partial export is a namespace, it is still an
                    // ordinary named read of the outer module. The synthesized namespace rename
                    // reference records the member read on the resolved target.
                    ExportUsage::Named(export_name.clone())
                }
                _ => ExportUsage::All,
            },
            required: evaluation_only,
        }
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.issue_source)
    }
}

impl EsmAssetReference {
    pub(crate) async fn code_generation(
        self: ResolvedVc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        scope_hoisting_context: ScopeHoistingContext<'_>,
        // References a compact re-export registration (`TURBOPACK_ESM_REEXPORT`) already imports
        // for itself. Emitting them here too would instantiate the module twice.
        subsumed_imports: &SubsumedImports,
        // Whether imports of ES modules are split into a link and an evaluation, see
        // `link_esm_imports` where this is decided for the importing module.
        link_imports: bool,
    ) -> Result<CodeGeneration> {
        let this = &*self.await?;

        if chunking_context
            .unused_references()
            .contains_key(&ResolvedVc::upcast(self))
            .await?
        {
            return Ok(CodeGeneration::empty());
        }

        // only chunked references can be imported
        if this
            .extras
            .as_deref()
            .and_then(|e| e.chunking_type)
            .is_none_or(|v| v != SpecifiedChunkingType::None)
        {
            let import_externals = this.import_externals;
            let referenced_asset = self.get_referenced_asset().await?;

            match &referenced_asset {
                ReferencedAsset::Unresolvable => {
                    // Insert code that throws immediately at time of import if a request is
                    // unresolvable
                    let request = &this.request;
                    let stmt = Stmt::Expr(ExprStmt {
                        expr: Box::new(throw_module_not_found_expr(request)),
                        span: DUMMY_SP,
                    });
                    return Ok(CodeGeneration::hoisted_stmt(
                        HoistedStmtKey::Deduplicated(format!("throw {request}").into()),
                        stmt,
                    ));
                }
                // A module without ECMAScript bindings (e.g. a stylesheet) may still
                // be imported for its side effects, which needs no code generation.
                ReferencedAsset::None
                | ReferencedAsset::Empty
                | ReferencedAsset::NonPlaceable(_) => {}
                _ => {
                    let mut result = vec![];
                    let mut early_result = vec![];

                    let merged_index = if let ReferencedAsset::Some(asset) = &referenced_asset {
                        scope_hoisting_context.get_module_index(*asset)
                    } else {
                        None
                    };

                    if let Some(merged_index) = merged_index {
                        // Insert a placeholder to inline the merged module at the right place
                        // relative to the other references (so to keep reference order).
                        result.push(CodeGenerationHoistedStmt::new(
                            HoistedStmtKey::Deduplicated(format!("hoisted {merged_index}").into()),
                            quote!(
                                "__turbopack_merged_esm__($id);" as Stmt,
                                id: Expr = Lit::Num(merged_index.into()).into(),
                            ),
                        ));
                    }

                    if merged_index.is_some()
                        && matches!(this.binding_usage().export, ExportUsage::Evaluation)
                    {
                        // No need to import: the module executes in this scope-hoisting group.
                    } else {
                        'import: {
                            let ident = referenced_asset
                                .get_ident(
                                    chunking_context,
                                    this.export_name
                                        .as_ref()
                                        .and_then(ModulePart::get_export)
                                        .or_else(|| {
                                            this.extras
                                                .as_deref()
                                                .and_then(|e| e.internal_binding.as_ref())
                                        })
                                        .cloned(),
                                    scope_hoisting_context,
                                )
                                .await?;
                            // `referenced_asset` must not be used past this point: the ident
                            // carries everything about the import
                            // target (see `ImportSource`) — notably,
                            // when the ident was resolved through a re-export chain, the
                            // directly-referenced asset is the outer (rename) module, not the one
                            // the emitted variable actually holds.
                            drop(referenced_asset);
                            let span = this
                                .issue_source
                                .to_swc_offsets()
                                .await?
                                .map_or(DUMMY_SP, |(start, end)| {
                                    Span::new(BytePos(start), BytePos(end))
                                });
                            match ident {
                                Some(ReferencedAssetIdent::LocalBinding { .. }) => {
                                    // no need to import
                                }
                                Some(ReferencedAssetIdent::Module {
                                    ctxt,
                                    export: _,
                                    import_source,
                                }) => {
                                    let namespace_key =
                                        (import_source.namespace_ident().to_owned(), ctxt);
                                    if subsumed_imports.namespaces.contains(&namespace_key)
                                        && (!matches!(
                                            this.binding_usage().export,
                                            ExportUsage::Evaluation
                                        ) || subsumed_imports.evaluation_spans.contains(&span))
                                    {
                                        // A compact re-export registration performs this import.
                                        // An evaluation import with a different span is a separate
                                        // earlier declaration of the same module and stays in
                                        // place.
                                        break 'import;
                                    }
                                    let name = Ident::new(
                                        namespace_key.0.into(),
                                        DUMMY_SP,
                                        ctxt.unwrap_or_default(),
                                    );
                                    // A pure import is dropped when nothing uses its result, which
                                    // is always the case for a separate evaluation.
                                    if link_imports
                                        && !this.is_pure_import
                                        && let ImportSource::Module { asset, .. } = &import_source
                                        && has_in_place_namespace(*asset).await?
                                    {
                                        let id = asset.chunk_item_id(chunking_context).await?;
                                        // Same key as the `$turbopack_import` this replaces.
                                        let (link, evaluate) = linked_import_stmts(
                                            name,
                                            &id,
                                            format!("{} {:?}", id, ctxt).into(),
                                            span,
                                        );
                                        early_result.push(link);
                                        result.push(evaluate);
                                        break 'import;
                                    }
                                    let (key, mut call_expr): (HoistedStmtKey, _) =
                                        match import_source {
                                            ImportSource::Module { asset, .. } => {
                                                let id =
                                                    asset.chunk_item_id(chunking_context).await?;
                                                // Include ctxt in the key to prevent incorrect
                                                // deduplication when multiple merged modules
                                                // import the same target but have different
                                                // syntax contexts (which would cause hygiene
                                                // to rename one of them).
                                                (
                                                    HoistedStmtKey::Deduplicated(
                                                        format!("{} {:?}", id, ctxt).into(),
                                                    ),
                                                    quote!(
                                                        "$turbopack_import($id)" as Expr,
                                                        turbopack_import: Expr = TURBOPACK_IMPORT.into(),
                                                        id: Expr = module_id_to_lit(&id),
                                                    ),
                                                )
                                            }
                                            ImportSource::External {
                                                request,
                                                ty: ExternalType::EcmaScriptModule,
                                                ..
                                            } => {
                                                if !*chunking_context
                                                    .environment()
                                                    .supports_esm_externals()
                                                    .await?
                                                {
                                                    turbobail!(
                                                        "the chunking context ({}) does not \
                                                         support external modules (esm request: \
                                                         {request})",
                                                        chunking_context.name()
                                                    );
                                                }
                                                let call = if import_externals {
                                                    quote!(
                                                        "$turbopack_external_import($id)" as Expr,
                                                        turbopack_external_import: Expr = TURBOPACK_EXTERNAL_IMPORT.into(),
                                                        id: Expr = Expr::Lit(request.to_string().into())
                                                    )
                                                } else {
                                                    quote!(
                                                        "$turbopack_external_require($id, () => require($id), true)" as Expr,
                                                        turbopack_external_require: Expr = TURBOPACK_EXTERNAL_REQUIRE.into(),
                                                        id: Expr = Expr::Lit(request.to_string().into())
                                                    )
                                                };
                                                (
                                                    HoistedStmtKey::Deduplicated(
                                                        name.sym.as_str().into(),
                                                    ),
                                                    call,
                                                )
                                            }
                                            ImportSource::External {
                                                request,
                                                ty: ExternalType::CommonJs | ExternalType::Url,
                                                ..
                                            } => {
                                                if !*chunking_context
                                                    .environment()
                                                    .supports_commonjs_externals()
                                                    .await?
                                                {
                                                    turbobail!(
                                                        "the chunking context ({}) does not \
                                                         support external modules (request: \
                                                         {request})",
                                                        chunking_context.name()
                                                    );
                                                }
                                                let call = quote!(
                                                    "$turbopack_external_require($id, () => require($id), true)" as Expr,
                                                    turbopack_external_require: Expr = TURBOPACK_EXTERNAL_REQUIRE.into(),
                                                    id: Expr = Expr::Lit(request.to_string().into())
                                                );
                                                (
                                                    HoistedStmtKey::Deduplicated(
                                                        name.sym.as_str().into(),
                                                    ),
                                                    call,
                                                )
                                            }
                                            // fallback in case we introduce a new `ExternalType`
                                            #[allow(unreachable_patterns)]
                                            ImportSource::External { request, ty, .. } => {
                                                bail!(
                                                    "Unsupported external type {:?} for ESM \
                                                     reference with request: {:?}",
                                                    ty,
                                                    request
                                                )
                                            }
                                        };
                                    if this.is_pure_import {
                                        call_expr.set_span(PURE_SP);
                                    }
                                    result.push(CodeGenerationHoistedStmt::new(
                                        key,
                                        var_decl_with_span(
                                            quote!(
                                                "var $name = $call;" as Stmt,
                                                name = name,
                                                call: Expr = call_expr
                                            ),
                                            span,
                                        ),
                                    ));
                                }
                                None => {
                                    // Nothing to import.
                                }
                            }
                        }
                    }
                    return Ok(CodeGeneration::new(
                        vec![],
                        result,
                        early_result,
                        vec![],
                        vec![],
                    ));
                }
            }
        };

        Ok(CodeGeneration::empty())
    }
}

/// The statements of an import that is split into a link and an evaluation, see `link_esm_imports`.
///
/// The first one binds the namespace variable `name`. It has to be hoisted early, before any import
/// of the module is evaluated. The second one evaluates the module and takes the place of the
/// import. It assigns the variable again, since an import evaluated in between can remove the
/// linked module from `require.cache`, which gives it a new namespace.
///
/// `key` identifies the import: a module imported several times is linked once, and evaluated once
/// at its first import.
pub(crate) fn linked_import_stmts(
    name: Ident,
    id: &ModuleId,
    key: RcStr,
    span: Span,
) -> (CodeGenerationHoistedStmt, CodeGenerationHoistedStmt) {
    let link = var_decl_with_span(
        quote!(
            "var $name = $turbopack_link($id);" as Stmt,
            name = name.clone(),
            turbopack_link: Expr = TURBOPACK_LINK.into(),
            id: Expr = module_id_to_lit(id),
        ),
        span,
    );
    // The call needs the span of the import too: no source mapping is emitted for the statement
    // itself, and the call is what shows up in the stack trace of an error in the imported module.
    let mut evaluate_call = quote!(
        "$turbopack_evaluate($id)" as Expr,
        turbopack_evaluate: Expr = TURBOPACK_EVALUATE.into(),
        id: Expr = module_id_to_lit(id),
    );
    evaluate_call.set_span(span);
    let evaluate = Stmt::Expr(ExprStmt {
        span,
        expr: Box::new(quote!(
            "$name = $call" as Expr,
            name = name,
            call: Expr = evaluate_call,
        )),
    });
    (
        CodeGenerationHoistedStmt::new(
            HoistedStmtKey::Deduplicated(format!("link {key}").into()),
            link,
        ),
        CodeGenerationHoistedStmt::new(HoistedStmtKey::Deduplicated(key), evaluate),
    )
}

/// Whether the namespace of `module` is the exports object its module record is created with, so it
/// can be linked before the module is evaluated (see `TURBOPACK_LINK`).
///
/// Modules can declare ESM exports and still replace that object while they evaluate: wrappers with
/// handwritten code take over the namespace of another module (`TURBOPACK_EXPORT_NAMESPACE`), and
/// star re-exports that can't be analyzed statically turn it into a proxy (`TURBOPACK_DYNAMIC`). So
/// this only accepts modules whose code comes from the regular code generation, which registers ESM
/// exports on the existing object.
pub(crate) async fn has_in_place_namespace(
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
) -> Result<bool> {
    if ResolvedVc::try_sidecast::<Box<dyn EcmascriptAnalyzable>>(module).is_none() {
        return Ok(false);
    }
    let EcmascriptExports::EsmExports(exports) = *module.get_exports().await? else {
        return Ok(false);
    };
    Ok(exports
        .expand_exports(ModuleExportUsageInfo::all())
        .await?
        .dynamic_exports
        .is_empty())
}

fn var_decl_with_span(mut decl: Stmt, span: Span) -> Stmt {
    match &mut decl {
        Stmt::Decl(Decl::Var(decl)) => decl.span = span,
        _ => panic!("Expected Stmt::Decl::Var"),
    };
    decl
}

#[turbo_tasks::value(shared)]
pub struct InvalidExport {
    export: RcStr,
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    source: IssueSource,
    /// The module containing the import declaration, used to find the other names imported by the
    /// same declaration (so they aren't suggested as alternatives).
    importing_module: ResolvedVc<EcmascriptModuleAsset>,
    /// The request of the import declaration.
    request: RcStr,
}

impl InvalidExport {
    /// Returns the export names referenced by the other specifiers of the import (or re-export)
    /// declaration that requested the missing export. All specifiers of one declaration share the
    /// declaration's span and request.
    ///
    /// This reads the importing module's parse result, so it's only meant to be called when the
    /// issue is rendered.
    async fn names_imported_by_same_declaration(&self) -> Result<FxHashSet<RcStr>> {
        let ParseResult::Ok { eval_context, .. } = &*self.importing_module.failsafe_parse().await?
        else {
            return Ok(FxHashSet::default());
        };
        let source = self.importing_module.await?.source;
        Ok(eval_context
            .imports
            .references()
            .filter_map(|r| {
                let ImportedSymbol::Symbol(name) = &r.imported_symbol else {
                    return None;
                };
                (IssueSource::from_swc_offsets(source, r.span.lo.to_u32(), r.span.hi.to_u32())
                    == self.source
                    && *r.module_path.to_string_lossy() == *self.request)
                    .then(|| RcStr::from(&**name))
            })
            .collect())
    }
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for InvalidExport {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Line(vec![
            StyledString::Text(rcstr!("Export ")),
            StyledString::Code(self.export.clone()),
            StyledString::Text(rcstr!(" doesn't exist in target module")),
        ]))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Bindings
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        self.source.file_path().await
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let export_names = all_known_export_names(*self.module).await?;
        let already_imported = self.names_imported_by_same_declaration().await?;
        let did_you_mean = export_names
            .iter()
            .filter(|s| !already_imported.contains(*s))
            .map(|s| (s, jaro(self.export.as_str(), s.as_str())))
            .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap())
            .map(|(s, _)| s);
        let mut lines = vec![StyledString::Line(vec![
            StyledString::Text(rcstr!("The export ")),
            StyledString::Code(self.export.clone()),
            StyledString::Text(rcstr!(" was not found in module ")),
            StyledString::Strong(self.module.ident().to_string().owned().await?),
            StyledString::Text(rcstr!(".")),
        ])];
        if let Some(did_you_mean) = did_you_mean {
            lines.push(StyledString::Line(vec![
                StyledString::Text(rcstr!("Did you mean to import ")),
                StyledString::Code(did_you_mean.clone()),
                StyledString::Text(rcstr!("?")),
            ]));
        } else if export_names.is_empty() {
            lines.push(StyledString::Strong(rcstr!(
                "The module has no exports at all."
            )));
        }
        // Otherwise all exports are already imported by the same declaration, so there is nothing
        // to suggest.
        lines.push(StyledString::Text(
            "All exports of the module are statically known (It doesn't have dynamic exports). So \
             it's known statically that the requested export doesn't exist."
                .into(),
        ));
        Ok(Some(StyledString::Stack(lines)))
    }

    async fn detail(&self) -> Result<Option<StyledString>> {
        let export_names = all_known_export_names(*self.module).await?;
        Ok(Some(StyledString::Line(vec![
            StyledString::Text(rcstr!("These are the exports of the module:\n")),
            StyledString::Code(
                export_names
                    .iter()
                    .map(|s| s.as_str())
                    .intersperse(", ")
                    .collect::<String>()
                    .into(),
            ),
        ])))
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }
}

#[turbo_tasks::value(shared)]
pub struct CircularReExport {
    export: RcStr,
    import: Option<RcStr>,
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    module_cycle: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for CircularReExport {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Line(vec![
            StyledString::Text(rcstr!("Export ")),
            StyledString::Code(self.export.clone()),
            StyledString::Text(rcstr!(" is a circular re-export")),
        ]))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Bindings
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.module.ident().await?.path.clone())
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Stack(vec![
            StyledString::Line(vec![StyledString::Text(rcstr!("The export"))]),
            StyledString::Line(vec![
                StyledString::Code(self.export.clone()),
                StyledString::Text(rcstr!(" of module ")),
                StyledString::Strong(self.module.ident().to_string().owned().await?),
            ]),
            StyledString::Line(vec![StyledString::Text(rcstr!(
                "is a re-export of the export"
            ))]),
            StyledString::Line(vec![
                StyledString::Code(self.import.clone().unwrap_or_else(|| rcstr!("*"))),
                StyledString::Text(rcstr!(" of module ")),
                StyledString::Strong(self.module_cycle.ident().to_string().owned().await?),
                StyledString::Text(rcstr!(".")),
            ]),
        ])))
    }

    fn source(&self) -> Option<IssueSource> {
        // TODO(PACK-4879): This should point at the buggy export by querying for the source
        // location
        None
    }
}
