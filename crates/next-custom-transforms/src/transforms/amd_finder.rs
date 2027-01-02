use swc_core::ecma::{
    ast::*,
    visit::{Visit, VisitWith},
};

/// Whether the file registers an AMD module through `define` and has no ES
/// module syntax of its own.
pub fn contains_amd(m: &Module) -> bool {
    if m.body.iter().any(ModuleItem::is_module_decl) {
        return false;
    }

    let calls_define = m.body.iter().any(|item| {
        matches!(
            item,
            ModuleItem::Stmt(Stmt::Expr(ExprStmt { expr, .. }))
                if matches!(
                    &**expr,
                    Expr::Call(CallExpr { callee: Callee::Expr(callee), .. })
                        if matches!(&**callee, Expr::Ident(i) if &*i.sym == "define")
                )
        )
    });

    calls_define || {
        let mut v = DefineAmdFinder::default();
        m.visit_with(&mut v);
        v.found
    }
}

#[derive(Default)]
struct DefineAmdFinder {
    found: bool,
}

impl Visit for DefineAmdFinder {
    fn visit_member_expr(&mut self, e: &MemberExpr) {
        if let Expr::Ident(obj) = &*e.obj
            && let MemberProp::Ident(prop) = &e.prop
            && &*obj.sym == "define"
            && &*prop.sym == "amd"
        {
            self.found = true;
            return;
        }

        e.visit_children_with(self);
    }
}

#[cfg(test)]
mod tests {
    use swc_core::{
        common::{FileName, SourceMap, sync::Lrc},
        ecma::parser::parse_file_as_module,
    };

    use super::contains_amd;

    fn detects(src: &str) -> bool {
        let cm = Lrc::new(SourceMap::default());
        let fm = cm.new_source_file(FileName::Anon.into(), src.to_string());
        let module = parse_file_as_module(
            &fm,
            Default::default(),
            Default::default(),
            None,
            &mut vec![],
        )
        .unwrap();

        contains_amd(&module)
    }

    #[test]
    fn amd_and_umd() {
        assert!(detects("define(['x'], function (x) {})"));
        assert!(detects(
            "(function (f) { if (typeof define === 'function' && define.amd) define(f) })(g)"
        ));
    }

    #[test]
    fn other_files() {
        assert!(!detects("var a = typeof b"));
        assert!(!detects("customElements.define('a', A)"));
        assert!(!detects("import a from 'a'; define(function () {})"));
    }
}
