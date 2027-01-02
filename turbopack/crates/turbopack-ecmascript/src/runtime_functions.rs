use std::{
    fmt::{Display, Formatter},
    ops::{BitOr, BitOrAssign},
};

use swc_core::{
    atoms::atom,
    ecma::ast::{Expr, MemberExpr, MemberProp},
};
use turbo_rcstr::rcstr;
use turbo_tasks::{ValueDefault, Vc};
use turbopack_core::compile_time_info::FreeVarReference;

/// Bitmask of optional runtime helpers and backend features referenced by bundled modules.
///
/// The browser runtime uses the union of capabilities across all modules in the build graph to
/// omit unused runtime helpers (dynamic export proxies, `require.context`, fake relative URLs,
/// dynamic CSS loading, worker `importScripts`, etc.) in production builds.
#[turbo_tasks::value(shared, task_input)]
#[derive(Debug, Clone, Copy, Default, Hash)]
pub struct EcmascriptRuntimeCapabilities(u16);

impl EcmascriptRuntimeCapabilities {
    pub const EMPTY: Self = Self(0);
    pub const DYNAMIC_EXPORT: Self = Self(1 << 0);
    pub const MODULE_CONTEXT: Self = Self(1 << 1);
    pub const RELATIVE_URL: Self = Self(1 << 2);
    pub const ASYNC_LOADER: Self = Self(1 << 3);
    pub const RUNTIME_REQUIRE: Self = Self(1 << 4);
    pub const REQUIRE_STUB: Self = Self(1 << 5);
    pub const LOAD_CHUNK: Self = Self(1 << 6);
    pub const RESOLVE_MODULE_ID_PATH: Self = Self(1 << 7);
    pub const RESOLVE_ABSOLUTE_PATH: Self = Self(1 << 8);
    pub const RESOLVE_FILE_URL: Self = Self(1 << 9);
    pub const EXPORT_URL: Self = Self(1 << 10);
    pub const CSS_CHUNK_LOADER: Self = Self(1 << 11);
    pub const WORKER_RUNTIME: Self = Self(1 << 12);
    pub const ASYNC_MODULE: Self = Self(1 << 13);

    pub const fn empty() -> Self {
        Self::EMPTY
    }

    pub const fn all() -> Self {
        Self((1 << 14) - 1)
    }

    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }

    pub fn insert(&mut self, other: Self) {
        self.0 |= other.0;
    }

    pub fn from_shortcut(shortcut: &str) -> Self {
        match shortcut {
            "j" => Self::DYNAMIC_EXPORT,
            "f" => Self(Self::MODULE_CONTEXT.0 | Self::ASYNC_LOADER.0),
            "U" => Self::RELATIVE_URL,
            "A" => Self::ASYNC_LOADER,
            "t" => Self::RUNTIME_REQUIRE,
            "z" => Self::REQUIRE_STUB,
            "l" => Self(Self::LOAD_CHUNK.0 | Self::CSS_CHUNK_LOADER.0),
            "L" => Self::CSS_CHUNK_LOADER,
            "R" => Self::RESOLVE_MODULE_ID_PATH,
            "P" => Self::RESOLVE_ABSOLUTE_PATH,
            "F" => Self::RESOLVE_FILE_URL,
            "q" => Self::EXPORT_URL,
            "G" | "b" | "X" => Self::WORKER_RUNTIME,
            _ => Self::EMPTY,
        }
    }
}

impl BitOr for EcmascriptRuntimeCapabilities {
    type Output = Self;

    fn bitor(self, rhs: Self) -> Self::Output {
        Self(self.0 | rhs.0)
    }
}

impl BitOrAssign for EcmascriptRuntimeCapabilities {
    fn bitor_assign(&mut self, rhs: Self) {
        self.0 |= rhs.0;
    }
}

#[turbo_tasks::value_impl]
impl ValueDefault for EcmascriptRuntimeCapabilities {
    #[turbo_tasks::function]
    fn value_default() -> Vc<Self> {
        Self::default().cell()
    }
}

pub struct TurbopackRuntimeFunctionShortcut {
    pub shortcut: &'static str,
    pub full: &'static str,
}

impl TurbopackRuntimeFunctionShortcut {
    pub const fn new(full: &'static str, shortcut: &'static str) -> Self {
        Self { full, shortcut }
    }

    pub fn bound(&self) -> String {
        format!(
            "__turbopack_context__.{}.bind(__turbopack_context__)",
            self.shortcut
        )
    }
}

impl Display for TurbopackRuntimeFunctionShortcut {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.full)
    }
}

impl From<&TurbopackRuntimeFunctionShortcut> for FreeVarReference {
    fn from(val: &TurbopackRuntimeFunctionShortcut) -> Self {
        FreeVarReference::Member(rcstr!("__turbopack_context__"), val.shortcut.into())
    }
}

impl From<&TurbopackRuntimeFunctionShortcut> for Expr {
    fn from(val: &TurbopackRuntimeFunctionShortcut) -> Self {
        Expr::Member(MemberExpr {
            obj: Box::new(Expr::Ident(atom!("__turbopack_context__").into())),
            prop: MemberProp::Ident(val.shortcut.into()),
            ..Default::default()
        })
    }
}

impl<'l> From<&'l TurbopackRuntimeFunctionShortcut> for &'l str {
    fn from(val: &TurbopackRuntimeFunctionShortcut) -> Self {
        val.full
    }
}

macro_rules! make_shortcut {
    ($shortcut:expr) => {
        const {
            &TurbopackRuntimeFunctionShortcut::new(
                concat!("__turbopack_context__.", $shortcut),
                $shortcut,
            )
        }
    };
}

pub const TURBOPACK_EXPORTS: &TurbopackRuntimeFunctionShortcut = make_shortcut!("e");
pub const TURBOPACK_MODULE: &TurbopackRuntimeFunctionShortcut = make_shortcut!("m");
pub const TURBOPACK_REQUIRE: &TurbopackRuntimeFunctionShortcut = make_shortcut!("r");
pub const TURBOPACK_ASYNC_LOADER: &TurbopackRuntimeFunctionShortcut = make_shortcut!("A");
pub const TURBOPACK_MODULE_CONTEXT: &TurbopackRuntimeFunctionShortcut = make_shortcut!("f");
pub const TURBOPACK_IMPORT: &TurbopackRuntimeFunctionShortcut = make_shortcut!("i");
pub const TURBOPACK_ESM: &TurbopackRuntimeFunctionShortcut = make_shortcut!("s");
pub const TURBOPACK_ESM_REEXPORT: &TurbopackRuntimeFunctionShortcut = make_shortcut!("S");
pub const TURBOPACK_EXPORT_VALUE: &TurbopackRuntimeFunctionShortcut = make_shortcut!("v");
pub const TURBOPACK_EXPORT_URL: &TurbopackRuntimeFunctionShortcut = make_shortcut!("q");
pub const TURBOPACK_EXPORT_NAMESPACE: &TurbopackRuntimeFunctionShortcut = make_shortcut!("n");
pub const TURBOPACK_CACHE: &TurbopackRuntimeFunctionShortcut = make_shortcut!("c");
pub const TURBOPACK_MODULES: &TurbopackRuntimeFunctionShortcut = make_shortcut!("M");
pub const TURBOPACK_MODULE_FEDERATION: &TurbopackRuntimeFunctionShortcut = make_shortcut!("B");
pub const TURBOPACK_FEDERATION_SHARED_VALUE: &TurbopackRuntimeFunctionShortcut =
    make_shortcut!("J");
pub const TURBOPACK_LOAD: &TurbopackRuntimeFunctionShortcut = make_shortcut!("l");
pub const TURBOPACK_LOAD_BY_URL: &TurbopackRuntimeFunctionShortcut = make_shortcut!("L");
pub const TURBOPACK_CLEAR_CHUNK_CACHE: &TurbopackRuntimeFunctionShortcut = make_shortcut!("C");
pub const TURBOPACK_DYNAMIC: &TurbopackRuntimeFunctionShortcut = make_shortcut!("j");
pub const TURBOPACK_RESOLVE_ABSOLUTE_PATH: &TurbopackRuntimeFunctionShortcut = make_shortcut!("P");
pub const TURBOPACK_RESOLVE_FILE_URL: &TurbopackRuntimeFunctionShortcut = make_shortcut!("F");
pub const TURBOPACK_RELATIVE_URL: &TurbopackRuntimeFunctionShortcut = make_shortcut!("U");
pub const TURBOPACK_RESOLVE_MODULE_ID_PATH: &TurbopackRuntimeFunctionShortcut = make_shortcut!("R");
pub const TURBOPACK_ASYNC_MODULE: &TurbopackRuntimeFunctionShortcut = make_shortcut!("a");
pub const TURBOPACK_EXTERNAL_REQUIRE: &TurbopackRuntimeFunctionShortcut = make_shortcut!("x");
pub const TURBOPACK_EXTERNAL_IMPORT: &TurbopackRuntimeFunctionShortcut = make_shortcut!("y");
pub const TURBOPACK_REFRESH: &TurbopackRuntimeFunctionShortcut = make_shortcut!("k");
pub const TURBOPACK_REQUIRE_STUB: &TurbopackRuntimeFunctionShortcut = make_shortcut!("z");
pub const TURBOPACK_REQUIRE_REAL: &TurbopackRuntimeFunctionShortcut = make_shortcut!("t");
pub const TURBOPACK_GLOBAL: &TurbopackRuntimeFunctionShortcut = make_shortcut!("g");
pub const TURBOPACK_CHUNK_RELATIVE_URL: &TurbopackRuntimeFunctionShortcut = make_shortcut!("h");
pub const TURBOPACK_GET_LOADED_JS_CHUNK_PATHS: &TurbopackRuntimeFunctionShortcut =
    make_shortcut!("G");
pub const TURBOPACK_RUNTIME_ROOT: &TurbopackRuntimeFunctionShortcut = make_shortcut!("w");
pub const TURBOPACK_CHUNK_BASE_PATH: &TurbopackRuntimeFunctionShortcut = make_shortcut!("b");
pub const TURBOPACK_ASSET_SUFFIX: &TurbopackRuntimeFunctionShortcut = make_shortcut!("X");

/// Adding an entry to this list will automatically ensure that `__turbopack_XXX__` can be called
/// from user code (by inserting a replacement into free_var_references)
pub const TURBOPACK_RUNTIME_FUNCTION_SHORTCUTS: [(&str, &TurbopackRuntimeFunctionShortcut); 27] = [
    ("__turbopack_require__", TURBOPACK_REQUIRE),
    ("__turbopack_module_context__", TURBOPACK_MODULE_CONTEXT),
    ("__turbopack_import__", TURBOPACK_IMPORT),
    ("__turbopack_export_value__", TURBOPACK_EXPORT_VALUE),
    ("__turbopack_export_url__", TURBOPACK_EXPORT_URL),
    ("__turbopack_export_namespace__", TURBOPACK_EXPORT_NAMESPACE),
    ("__turbopack_modules__", TURBOPACK_MODULES),
    (
        "__turbopack_module_federation__",
        TURBOPACK_MODULE_FEDERATION,
    ),
    (
        "__turbopack_federation_shared_value__",
        TURBOPACK_FEDERATION_SHARED_VALUE,
    ),
    ("__turbopack_load__", TURBOPACK_LOAD),
    ("__turbopack_load_by_url__", TURBOPACK_LOAD_BY_URL),
    ("__turbopack_dynamic__", TURBOPACK_DYNAMIC),
    (
        "__turbopack_resolve_absolute_path__",
        TURBOPACK_RESOLVE_ABSOLUTE_PATH,
    ),
    ("__turbopack_resolve_file_url__", TURBOPACK_RESOLVE_FILE_URL),
    ("__turbopack_relative_url__", TURBOPACK_RELATIVE_URL),
    (
        "__turbopack_resolve_module_id_path__",
        TURBOPACK_RESOLVE_MODULE_ID_PATH,
    ),
    ("__turbopack_external_require__", TURBOPACK_EXTERNAL_REQUIRE),
    ("__turbopack_external_import__", TURBOPACK_EXTERNAL_IMPORT),
    ("__turbopack_refresh__", TURBOPACK_REFRESH),
    ("__turbopack_require_stub__", TURBOPACK_REQUIRE_STUB),
    ("__turbopack_require_real__", TURBOPACK_REQUIRE_REAL),
    (
        "__turbopack_clear_chunk_cache__",
        TURBOPACK_CLEAR_CHUNK_CACHE,
    ),
    (
        "__turbopack_chunk_relative_url__",
        TURBOPACK_CHUNK_RELATIVE_URL,
    ),
    (
        "__turbopack_get_loaded_js_chunk_paths__",
        TURBOPACK_GET_LOADED_JS_CHUNK_PATHS,
    ),
    ("__turbopack_chunk_base_path__", TURBOPACK_CHUNK_BASE_PATH),
    ("__turbopack_chunk_asset_suffix__", TURBOPACK_ASSET_SUFFIX),
    ("__turbopack_runtime_root__", TURBOPACK_RUNTIME_ROOT),
];

#[cfg(test)]
mod tests {
    use super::EcmascriptRuntimeCapabilities;

    #[test]
    fn explicit_load_shortcuts_retain_css_chunk_loader() {
        let load = EcmascriptRuntimeCapabilities::from_shortcut("l");
        assert!(load.contains(EcmascriptRuntimeCapabilities::LOAD_CHUNK));
        assert!(load.contains(EcmascriptRuntimeCapabilities::CSS_CHUNK_LOADER));

        let load_by_url = EcmascriptRuntimeCapabilities::from_shortcut("L");
        assert!(load_by_url.contains(EcmascriptRuntimeCapabilities::CSS_CHUNK_LOADER));
    }
}
