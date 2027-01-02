use std::collections::HashSet;

use swc_core::{
    common::{Spanned, comments::Comments},
    ecma::{
        ast::{
            Decl, DefaultDecl, ExportDecl, ExportDefaultDecl, FnDecl, FnExpr, Id, Pat, Program,
            VarDecl,
        },
        visit::{Visit, VisitWith, noop_visit_type},
    },
};

use crate::swc_comments::MutableComments;

const NO_SIDE_EFFECTS_FLAG: &str = "NO_SIDE_EFFECTS";

/// Bindings declared with an SWC-compatible `NO_SIDE_EFFECTS` annotation.
#[derive(Default, Debug)]
pub(crate) struct NoSideEffectsInfo {
    bindings: HashSet<Id>,
    default_export: bool,
}

impl NoSideEffectsInfo {
    pub(crate) fn from_parsed_program(program: &Program, comments: &MutableComments) -> Self {
        // On the normal parser path we can rule out all candidates with a comment-only scan.
        if comments.has_any_leading_flag(NO_SIDE_EFFECTS_FLAG) {
            collect_no_side_effects(program, Some(comments))
        } else {
            Self::default()
        }
    }

    pub(crate) fn contains(&self, id: &Id) -> bool {
        self.bindings.contains(id)
    }

    pub(crate) fn default_export(&self) -> bool {
        self.default_export
    }
}

pub(crate) fn collect_no_side_effects(
    program: &Program,
    comments: Option<&dyn Comments>,
) -> NoSideEffectsInfo {
    let Some(comments) = comments else {
        return NoSideEffectsInfo::default();
    };
    let mut collector = NoSideEffectsCollector {
        comments,
        info: NoSideEffectsInfo::default(),
    };
    program.visit_with(&mut collector);
    collector.info
}

struct NoSideEffectsCollector<'a> {
    comments: &'a dyn Comments,
    info: NoSideEffectsInfo,
}

impl NoSideEffectsCollector<'_> {
    fn has_annotation(&self, span: swc_core::common::Span) -> bool {
        self.comments.has_flag(span.lo, NO_SIDE_EFFECTS_FLAG)
    }

    fn collect_var_decl(&mut self, declaration: &VarDecl, export_annotated: bool) {
        declaration.visit_children_with(self);
        let declaration_annotated = export_annotated || self.has_annotation(declaration.span);
        for declarator in &declaration.decls {
            if let Pat::Ident(binding) = &declarator.name
                && let Some(initializer) = &declarator.init
                && (declaration_annotated
                    || self.has_annotation(declarator.span)
                    || self.has_annotation(initializer.span()))
            {
                self.info.bindings.insert(binding.id.to_id());
            }
        }
    }
}

impl Visit for NoSideEffectsCollector<'_> {
    noop_visit_type!();

    fn visit_fn_decl(&mut self, function: &FnDecl) {
        function.visit_children_with(self);

        if self.has_annotation(function.function.span) {
            self.info.bindings.insert(function.ident.to_id());
        }
    }

    fn visit_fn_expr(&mut self, function: &FnExpr) {
        function.visit_children_with(self);

        if let Some(ident) = &function.ident
            && self.has_annotation(function.function.span)
        {
            self.info.bindings.insert(ident.to_id());
        }
    }

    fn visit_export_decl(&mut self, export: &ExportDecl) {
        match &export.decl {
            Decl::Fn(function) if self.has_annotation(export.span) => {
                function.visit_children_with(self);
                self.info.bindings.insert(function.ident.to_id());
            }
            Decl::Var(declaration) => {
                self.collect_var_decl(declaration, self.has_annotation(export.span));
            }
            _ => export.visit_children_with(self),
        }
    }

    fn visit_export_default_decl(&mut self, export: &ExportDefaultDecl) {
        if let DefaultDecl::Fn(function) = &export.decl {
            function.visit_children_with(self);
            if self.has_annotation(export.span) || self.has_annotation(function.function.span) {
                self.info.default_export = true;
                if let Some(ident) = &function.ident {
                    self.info.bindings.insert(ident.to_id());
                }
            }
        } else {
            export.visit_children_with(self);
        }
    }

    fn visit_var_decl(&mut self, declaration: &VarDecl) {
        self.collect_var_decl(declaration, false);
    }
}

#[cfg(test)]
mod tests {
    use swc_core::{
        common::{FileName, GLOBALS, SourceMap, comments::SingleThreadedComments},
        ecma::{
            ast::EsVersion,
            parser::{Syntax, TsSyntax, parse_file_as_program},
        },
    };

    use super::*;

    #[test]
    fn collects_annotations_on_variable_declarations() {
        let info = collect_es_module_annotations(
            r#"
                /*#__NO_SIDE_EFFECTS__*/ const constBinding = () => {}, alsoAnnotated = other;
                /*@__NO_SIDE_EFFECTS__*/ let letBinding = () => {}, uninitialized;
                /*#__NO_SIDE_EFFECTS__*/ var varBinding = () => {}, { destructured } = obj;
                export /*#__NO_SIDE_EFFECTS__*/ const exported = () => {};
                const unannotated = () => {}, /*@__NO_SIDE_EFFECTS__*/ declarator = other;
                const initializer = /*#__NO_SIDE_EFFECTS__*/ other;
            "#,
        );
        assert_bindings(
            &info,
            &[
                "constBinding",
                "alsoAnnotated",
                "letBinding",
                "varBinding",
                "exported",
                "declarator",
                "initializer",
            ],
        );
    }

    #[test]
    fn collects_annotations_before_export_keyword() {
        let info = collect_es_module_annotations(
            r#"
                /*#__NO_SIDE_EFFECTS__*/ export function named() {}
                /*@__NO_SIDE_EFFECTS__*/ export const variable = () => {}, { destructured } = obj;
                /*#__NO_SIDE_EFFECTS__*/ export default function namedDefault() {}
                /*#__NO_SIDE_EFFECTS__*/ export { unannotated };
                const unannotated = () => {};
            "#,
        );
        assert_bindings(&info, &["named", "variable", "namedDefault"]);
        assert!(info.default_export());

        assert!(
            collect_es_module_annotations("/*#__NO_SIDE_EFFECTS__*/ export default function () {}")
                .default_export()
        );
        assert!(
            !collect_es_module_annotations("/*#__NO_SIDE_EFFECTS__*/ export default (() => {});")
                .default_export()
        );
    }

    #[test]
    fn comment_precheck_preserves_marker_matching() {
        let unannotated = collect_es_module_annotations(
            "// #__NO_SIDE_EFFECTS__\nconst lineComment = () => {};\n/** @__NO_SIDE_EFFECTS__ \
             extra */\nconst nearMatch = () => {};",
        );
        assert_bindings(&unannotated, &[]);

        let doc_block = collect_es_module_annotations(
            "/**\n * @__NO_SIDE_EFFECTS__\n */\nconst docBlock = () => {};",
        );
        assert_bindings(&doc_block, &["docBlock"]);

        let block =
            collect_es_module_annotations("/*#__NO_SIDE_EFFECTS__*/ const block = () => {};");
        assert_bindings(&block, &["block"]);
    }

    fn collect_es_module_annotations(source: &str) -> NoSideEffectsInfo {
        GLOBALS.set(&Default::default(), || {
            let source =
                SourceMap::default().new_source_file(FileName::Anon.into(), source.to_owned());
            let comments = MutableComments::new();
            let mut errors = Vec::new();
            let program = parse_file_as_program(
                &source,
                Syntax::Es(Default::default()),
                EsVersion::EsNext,
                Some(&comments),
                &mut errors,
            )
            .expect("fixture should parse");
            assert!(errors.is_empty(), "fixture should not contain parse errors");
            let optimized = NoSideEffectsInfo::from_parsed_program(&program, &comments);
            let fallback = collect_no_side_effects(&program, Some(&comments));
            assert_eq!(optimized.bindings, fallback.bindings);
            assert_eq!(optimized.default_export, fallback.default_export);
            optimized
        })
    }

    fn assert_bindings(info: &NoSideEffectsInfo, expected: &[&str]) {
        let actual: HashSet<_> = info
            .bindings
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        assert_eq!(actual, expected.iter().copied().collect());
    }

    #[test]
    fn collects_annotations_without_visiting_typescript_nodes() {
        GLOBALS.set(&Default::default(), || {
            let source_map = SourceMap::default();
            let source = source_map.new_source_file(
                FileName::Custom("fixture.ts".into()).into(),
                r#"
                    interface Shape { value: string }
                    type Alias = Shape["value"]

                    export const annotated: (value: Alias) => Alias =
                        /*#__NO_SIDE_EFFECTS__*/ function (value: Alias): Alias { return value }

                    export default /*#__NO_SIDE_EFFECTS__*/ function (value: Alias): Alias {
                        return value
                    }
                "#,
            );
            let comments = SingleThreadedComments::default();
            let mut errors = Vec::new();
            let program = parse_file_as_program(
                &source,
                Syntax::Typescript(TsSyntax::default()),
                EsVersion::EsNext,
                Some(&comments),
                &mut errors,
            )
            .expect("TypeScript fixture should parse");
            assert!(errors.is_empty(), "fixture should not contain parse errors");

            let info = collect_no_side_effects(&program, Some(&comments));
            assert!(
                info.bindings.iter().any(|(name, _)| name == "annotated"),
                "annotated TypeScript binding should be collected"
            );
            assert!(info.default_export());
        });
    }
}
