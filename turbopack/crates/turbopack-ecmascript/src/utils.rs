use std::{collections::BTreeMap, ops::Deref};

use bincode::{Decode, Encode};
use serde::Serialize;
use smallvec::SmallVec;
use swc_core::{
    common::{DUMMY_SP, SyntaxContext},
    ecma::ast::{ComputedPropName, Expr, Lit, MemberProp, ObjectPatProp, Pat, PropName, Str},
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{NonLocalValue, TaskInput};
use turbopack_core::{
    chunk::ModuleId,
    resolve::{MemberUsage, merge_member_maps, pattern::Pattern},
};

use crate::{
    analyzer::{
        ConstantNumber, ConstantValue, JsValue, JsValueUrlKind, ModuleValue, WellKnownFunctionKind,
        WellKnownObjectKind,
    },
    ast_path_trie::AstPathId,
};

pub fn unparen(expr: &Expr) -> &Expr {
    if let Some(expr) = expr.as_paren() {
        return unparen(&expr.expr);
    }
    if let Expr::Seq(seq) = expr {
        return unparen(seq.exprs.last().unwrap());
    }
    expr
}

/// The statically-known export name read by a member property (`obj.foo` /
/// `obj["foo"]`), or `None` for a dynamic/computed access.
pub(crate) fn extract_name_from_member_prop(prop: &MemberProp) -> Option<SmallVec<[RcStr; 1]>> {
    match prop {
        MemberProp::Ident(ident) => Some(SmallVec::from_buf([ident.sym.as_str().into()])),
        MemberProp::Computed(ComputedPropName {
            expr: Expr::Lit(Lit::Str(s)),
            ..
        }) => s.value.as_str().map(|v| SmallVec::from_buf([v.into()])),
        _ => None,
    }
}

/// The statically-known export names bound by an object destructuring pattern
/// (`const { a, b } = …`), or `None` for a rest element or computed key.
pub(crate) fn extract_names_from_object_pat(pat: &Pat) -> Option<SmallVec<[RcStr; 1]>> {
    let Pat::Object(obj_pat) = pat else {
        return None;
    };
    let mut names = SmallVec::new();
    for prop in &obj_pat.props {
        match prop {
            ObjectPatProp::KeyValue(kv) => match &kv.key {
                PropName::Ident(ident) => names.push(ident.sym.as_str().into()),
                PropName::Str(s) => names.push(s.value.as_str()?.into()),
                _ => return None, // computed key, can't determine statically
            },
            ObjectPatProp::Assign(assign) => {
                names.push(assign.key.sym.as_str().into());
            }
            ObjectPatProp::Rest(_) => return None, // rest pattern means all exports needed
        }
    }
    Some(names)
}

/// Extracts the (possibly nested) members read by an object destructuring pattern:
/// `{ a, b: { c }, d = 1 }` reads `{ a: All, b: { c: All }, d: All }`.
///
/// Returns `None` if the pattern isn't an object pattern, or reads members that can't be
/// determined statically (a rest element or a computed key). Nested patterns that can't be
/// narrowed read their member as a whole.
pub(crate) fn extract_member_usage_from_object_pat(
    pat: &Pat,
) -> Option<BTreeMap<RcStr, MemberUsage>> {
    let Pat::Object(obj_pat) = pat else {
        return None;
    };
    let mut members = BTreeMap::new();
    for prop in &obj_pat.props {
        let (name, usage): (RcStr, _) = match prop {
            ObjectPatProp::KeyValue(kv) => {
                let name = match &kv.key {
                    PropName::Ident(ident) => ident.sym.as_str().into(),
                    PropName::Str(s) => s.value.as_str()?.into(),
                    PropName::Computed(ComputedPropName { expr, .. }) => match &**expr {
                        Expr::Lit(Lit::Str(s)) => s.value.as_str()?.into(),
                        _ => return None, // computed key, can't determine statically
                    },
                    _ => return None, // numeric or bigint key, not an export name
                };
                (name, member_usage_of_pat(&kv.value))
            }
            // `{ a = 1 }` still reads `a`.
            ObjectPatProp::Assign(assign) => (assign.key.sym.as_str().into(), MemberUsage::All),
            ObjectPatProp::Rest(_) => return None, // rest pattern means all members are read
        };
        merge_member_maps(&mut members, &BTreeMap::from([(name, usage)]));
    }
    Some(members)
}

/// How a destructuring pattern reads the value it is matched against.
fn member_usage_of_pat(pat: &Pat) -> MemberUsage {
    match pat {
        Pat::Object(_) => {
            extract_member_usage_from_object_pat(pat).map_or(MemberUsage::All, MemberUsage::Members)
        }
        // `{ a: { b } = {} }`: the default only applies to `undefined`, the members read are the
        // same.
        Pat::Assign(assign) => member_usage_of_pat(&assign.left),
        _ => MemberUsage::All,
    }
}

/// Converts a js-value into a Pattern for matching resources.
pub fn js_value_to_pattern(value: &JsValue<'_>) -> Pattern {
    match value {
        JsValue::Constant(v) => Pattern::Constant(match v {
            ConstantValue::Str(str) => {
                // Normalize windows file paths when constructing the pattern.
                // See PACK-3279
                if str.as_str().contains("\\") {
                    RcStr::from(str.to_string().replace('\\', "/"))
                } else {
                    str.as_rcstr()
                }
            }
            ConstantValue::True => rcstr!("true"),
            ConstantValue::False => rcstr!("false"),
            ConstantValue::Null => rcstr!("null"),
            ConstantValue::Num(ConstantNumber(n)) => n.to_string().into(),
            ConstantValue::BigInt(n) => n.to_string().into(),
            ConstantValue::Regex((exp, flags)) => format!("/{exp}/{flags}").into(),
            ConstantValue::Undefined => rcstr!("undefined"),
        }),
        JsValue::Url(v, JsValueUrlKind::Relative) => Pattern::Constant(v.as_rcstr()),
        JsValue::Alternatives {
            total_nodes: _,
            values,
            logical_property: _,
        } => {
            let mut alts = Pattern::Alternatives(values.iter().map(js_value_to_pattern).collect());
            alts.normalize();
            alts
        }
        JsValue::Concat(_, parts) => {
            let mut concats =
                Pattern::Concatenation(parts.iter().map(js_value_to_pattern).collect());
            concats.normalize();
            concats
        }
        JsValue::Add(..) => {
            // TODO do we need to handle that here
            // or is that already covered by normalization of JsValue
            Pattern::Dynamic
        }
        _ => Pattern::Dynamic,
    }
}

const JS_MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;

pub fn module_id_to_lit(module_id: &ModuleId) -> Expr {
    Expr::Lit(match module_id {
        ModuleId::Number(n) => {
            if *n <= JS_MAX_SAFE_INTEGER {
                Lit::Num((*n as f64).into())
            } else {
                Lit::Str(Str {
                    span: DUMMY_SP,
                    value: n.to_string().into(),
                    raw: None,
                })
            }
        }
        ModuleId::String(s) => Lit::Str(Str {
            span: DUMMY_SP,
            value: (s as &str).into(),
            raw: None,
        }),
    })
}

pub struct StringifyModuleId<'a>(pub &'a ModuleId);

impl std::fmt::Display for StringifyModuleId<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.0 {
            ModuleId::Number(n) => {
                if *n <= JS_MAX_SAFE_INTEGER {
                    n.fmt(f)
                } else {
                    write!(f, "\"{n}\"")
                }
            }
            ModuleId::String(s) => StringifyJs(s).fmt(f),
        }
    }
}

pub struct StringifyJs<'a, T>(pub &'a T)
where
    T: ?Sized;

impl<T> std::fmt::Display for StringifyJs<'_, T>
where
    T: Serialize + ?Sized,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        /// [`std::fmt::Formatter`] does not implement [`std::io::Write`],
        /// so we need to wrap it in a struct that does.
        struct DisplayWriter<'a, 'b> {
            f: &'a mut std::fmt::Formatter<'b>,
        }

        impl std::io::Write for DisplayWriter<'_, '_> {
            fn write(&mut self, bytes: &[u8]) -> std::result::Result<usize, std::io::Error> {
                self.f
                    .write_str(std::str::from_utf8(bytes).map_err(std::io::Error::other)?)
                    .map_err(std::io::Error::other)?;
                Ok(bytes.len())
            }

            fn flush(&mut self) -> std::result::Result<(), std::io::Error> {
                unreachable!()
            }
        }

        let to_writer = match f.alternate() {
            true => serde_json::to_writer_pretty,
            false => serde_json::to_writer,
        };

        to_writer(DisplayWriter { f }, self.0).map_err(|_err| std::fmt::Error)
    }
}

/// Formats a property access on `object` in its shortest form: `object.name` when `name` is a
/// plain (ASCII) identifier, `object["name"]` otherwise.
pub struct PropertyAccessJs<'a>(pub &'a str, pub &'a str);

impl std::fmt::Display for PropertyAccessJs<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let PropertyAccessJs(object, name) = *self;
        let mut chars = name.chars();
        let is_ident = chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
            && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$');
        if is_ident {
            write!(f, "{object}.{name}")
        } else {
            write!(f, "{object}[{}]", StringifyJs(name))
        }
    }
}

pub struct FormatIter<T: Iterator, F: Fn() -> T>(pub F);

macro_rules! format_iter {
    ($trait:path) => {
        impl<T: Iterator, F: Fn() -> T> $trait for FormatIter<T, F>
        where
            T::Item: $trait,
        {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                for item in self.0() {
                    item.fmt(f)?;
                }
                Ok(())
            }
        }
    };
}

format_iter!(std::fmt::Binary);
format_iter!(std::fmt::Debug);
format_iter!(std::fmt::Display);
format_iter!(std::fmt::LowerExp);
format_iter!(std::fmt::LowerHex);
format_iter!(std::fmt::Octal);
format_iter!(std::fmt::Pointer);
format_iter!(std::fmt::UpperExp);
format_iter!(std::fmt::UpperHex);

#[derive(Clone, Copy, PartialEq, Eq, Debug, NonLocalValue, Hash, Encode, Decode)]
pub enum AstPathRange {
    /// The ast path to the block or expression.
    Exact(AstPathId),
    /// The ast path to a expression just before the range in the parent of the
    /// specific ast path.
    StartAfter(AstPathId),
}

/// Converts a module value (ie an import) to a well known object,
/// which we specifically handle.
pub fn module_value_to_well_known_object<'a>(module_value: &ModuleValue) -> Option<JsValue<'a>> {
    Some(match module_value.module.as_bytes() {
        b"node:path" | b"path" => JsValue::WellKnownObject(WellKnownObjectKind::PathModule),
        b"node:fs/promises" | b"fs/promises" => {
            JsValue::WellKnownObject(WellKnownObjectKind::FsModule)
        }
        b"node:fs" | b"fs" => JsValue::WellKnownObject(WellKnownObjectKind::FsModule),
        b"node:child_process" | b"child_process" => {
            JsValue::WellKnownObject(WellKnownObjectKind::ChildProcessModule)
        }
        b"node:os" | b"os" => JsValue::WellKnownObject(WellKnownObjectKind::OsModule),
        b"node:process" | b"process" => {
            JsValue::WellKnownObject(WellKnownObjectKind::NodeProcessModule)
        }
        b"node:url" | b"url" => JsValue::WellKnownObject(WellKnownObjectKind::UrlModule),
        b"node:module" | b"module" => JsValue::WellKnownObject(WellKnownObjectKind::ModuleModule),
        b"node:worker_threads" | b"worker_threads" => {
            JsValue::WellKnownObject(WellKnownObjectKind::WorkerThreadsModule)
        }
        b"node-pre-gyp" | b"@mapbox/node-pre-gyp" => {
            JsValue::WellKnownObject(WellKnownObjectKind::NodePreGyp)
        }
        b"node-gyp-build" => JsValue::WellKnownFunction(WellKnownFunctionKind::NodeGypBuild),
        b"node:bindings" | b"bindings" => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::NodeBindings)
        }
        b"express" => JsValue::WellKnownFunction(WellKnownFunctionKind::NodeExpress),
        b"strong-globalize" => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::NodeStrongGlobalize)
        }
        b"resolve-from" => JsValue::WellKnownFunction(WellKnownFunctionKind::NodeResolveFrom),
        b"@grpc/proto-loader" => JsValue::WellKnownObject(WellKnownObjectKind::NodeProtobufLoader),
        b"fs-extra" => JsValue::WellKnownObject(WellKnownObjectKind::FsExtraModule),
        b"graceful-fs" => JsValue::WellKnownObject(WellKnownObjectKind::GracefulFsModule),
        _ => return None,
    })
}

#[derive(Hash, Debug, Clone, Copy, Eq, PartialEq, Encode, Decode)]
pub struct AstSyntaxContext(#[bincode(with_serde)] SyntaxContext);

impl TaskInput for AstSyntaxContext {
    const MAY_NEED_RESOLVE: bool = false;

    fn is_transient(&self) -> bool {
        false
    }
}
unsafe impl NonLocalValue for AstSyntaxContext {}

impl Deref for AstSyntaxContext {
    type Target = SyntaxContext;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl From<SyntaxContext> for AstSyntaxContext {
    fn from(v: SyntaxContext) -> Self {
        Self(v)
    }
}

/// Generates an inline source map comment that maps back to the original file in a trivial way
///
/// This is useful for source transforms that convert non-JS files (like text or binary files)
/// into ES modules. The inline source map ensures that debuggers and error stacks show
/// the original file path rather than the generated code.
///
/// # Arguments
/// * `original_path` - The path to the original file (used in source map's "sources" field)
/// * `original_content` - The original file content (used in source map's "sourcesContent" field)
///
/// # Returns
/// An inline source map comment (e.g., `//# sourceMappingURL=data:application/json;base64,...`)
pub fn inline_source_map_comment(original_path: &str, original_content: &str) -> String {
    let source_map = serde_json::json!({
        "version": 3,
        "sources": [format!("turbopack:///{}", original_path)],
        "sourcesContent": [original_content],
        "names": [],
        // Maps 0:0 in the output code to 0:0 in the original. Sufficient for
        // bundle analyzers to attribute the bytes in the output chunks
        "mappings": "AAAA",
    });

    let source_map_base64 = data_encoding::BASE64.encode(source_map.to_string().as_bytes());

    format!(
        "//# sourceMappingURL=data:application/json;base64,{}",
        source_map_base64
    )
}

#[cfg(test)]
mod tests {
    use turbo_rcstr::rcstr;
    use turbopack_core::resolve::pattern::Pattern;

    use crate::{
        analyzer::{BumpVec, ConstantString, ConstantValue, JsValue, ThreadLocal},
        utils::{PropertyAccessJs, js_value_to_pattern},
    };

    #[test]
    fn property_access_uses_shortest_form() {
        let access = |name| PropertyAccessJs("a", name).to_string();
        assert_eq!(access("b"), "a.b");
        assert_eq!(access("$_x1"), "a.$_x1");
        assert_eq!(access("b-c"), r#"a["b-c"]"#);
        assert_eq!(access("1x"), r#"a["1x"]"#);
        assert_eq!(access("é"), r#"a["é"]"#);
        assert_eq!(access(""), r#"a[""]"#);
    }

    #[test]
    fn test_path_normalization_in_pattern() {
        let arena = ThreadLocal::new();
        assert_eq!(
            Pattern::Constant(rcstr!("hello/world")),
            js_value_to_pattern(&JsValue::Constant(ConstantValue::Str(
                ConstantString::RcStr(rcstr!("hello\\world"))
            )))
        );

        assert_eq!(
            Pattern::Constant(rcstr!("hello/world")),
            js_value_to_pattern(&JsValue::Concat(
                1,
                BumpVec::from_iter_in(
                    arena.get_or_default(),
                    [
                        rcstr!("hello").into(),
                        rcstr!("\\").into(),
                        rcstr!("world").into()
                    ]
                )
            ))
        );
    }

    #[test]
    fn test_inline_source_map_comment() {
        use super::inline_source_map_comment;

        let comment = inline_source_map_comment("test.txt", "hello");

        assert!(comment.starts_with("//# sourceMappingURL=data:application/json;base64,"));

        // Verify the source map is valid JSON when decoded
        let source_map_part = comment
            .split("base64,")
            .nth(1)
            .expect("should have base64 part");
        let decoded = data_encoding::BASE64
            .decode(source_map_part.as_bytes())
            .expect("should decode");
        let json: serde_json::Value =
            serde_json::from_slice(&decoded).expect("should be valid JSON");

        assert_eq!(json["version"], 3);
        assert_eq!(json["sources"][0], "turbopack:///test.txt");
        assert_eq!(json["sourcesContent"][0], "hello");
        assert_eq!(json["mappings"], "AAAA");
    }
}
