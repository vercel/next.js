use std::{iter, mem::take};

pub mod kinds;
pub mod require_context;

use anyhow::Result;
use either::Either;
use smallvec::SmallVec;
use turbo_rcstr::rcstr;
use turbo_tasks::Vc;
use turbopack_core::{compile_time_info::CompileTimeInfo, environment::Rendering};
use url::Url;

use super::{
    ConstantValue, JsValue, JsValueUrlKind, Modified, ModuleValue, WellKnownFunctionKind,
    WellKnownObjectKind,
};
use crate::analyzer::{Bump, BumpVec, RequireContextValue, ThreadLocal};

pub async fn replace_well_known<'a>(
    arena: &'a ThreadLocal<Bump>,
    value: JsValue<'a>,
    compile_time_info: Vc<CompileTimeInfo>,
    allow_project_root_tracing: bool,
) -> Result<(JsValue<'a>, Modified)> {
    Ok(match value {
        JsValue::Call(_, call) if matches!(call.callee(), JsValue::WellKnownFunction(_)) => {
            let (callee, args) = call.into_parts();
            let JsValue::WellKnownFunction(kind) = callee else {
                unreachable!()
            };
            (
                well_known_function_call(
                    arena,
                    kind,
                    JsValue::unknown_empty(false, rcstr!("this is not analyzed yet")),
                    args,
                    compile_time_info,
                    allow_project_root_tracing,
                )
                .await?,
                Modified::Yes,
            )
        }
        JsValue::Member(_, mut obj, mut prop) if matches!(&*obj, JsValue::WellKnownObject(_)) => {
            let JsValue::WellKnownObject(kind) = take(&mut *obj) else {
                unreachable!()
            };
            well_known_object_member(arena, kind, take(&mut *prop), compile_time_info).await?
        }
        JsValue::Member(_, mut obj, mut prop) if matches!(&*obj, JsValue::WellKnownFunction(_)) => {
            let JsValue::WellKnownFunction(kind) = take(&mut *obj) else {
                unreachable!()
            };
            well_known_function_member(arena.get_or_default(), kind, take(&mut *prop))
        }
        JsValue::Member(_, mut obj, mut prop) if matches!(&*obj, JsValue::Array { .. }) => {
            match prop.as_str() {
                Some("filter") => (
                    JsValue::WellKnownFunction(WellKnownFunctionKind::ArrayFilter),
                    Modified::Yes,
                ),
                Some("forEach") => (
                    JsValue::WellKnownFunction(WellKnownFunctionKind::ArrayForEach),
                    Modified::Yes,
                ),
                Some("map") => (
                    JsValue::WellKnownFunction(WellKnownFunctionKind::ArrayMap),
                    Modified::Yes,
                ),
                _ => (
                    JsValue::member(arena.get_or_default(), take(&mut *obj), take(&mut *prop)),
                    Modified::No,
                ),
            }
        }
        // module.hot → WellKnownObject(ModuleHot) (only when HMR is enabled)
        JsValue::Member(_, obj, prop)
            if matches!(&*obj, JsValue::FreeVar(name) if &**name == "module")
                && prop.as_str() == Some("hot")
                && compile_time_info.await?.hot_module_replacement_enabled =>
        {
            (
                JsValue::WellKnownObject(WellKnownObjectKind::ModuleHot),
                Modified::Yes,
            )
        }
        _ => (value, Modified::No),
    })
}

/// Returns the well-known value of a global variable, e.g. `process` or `URL`.
///
/// This only covers actual globals, i.e. values that are also reachable as a property of the
/// global object (`globalThis.process`). Module-scoped free variables like `require` or
/// `__dirname` are not included.
///
/// `ignore` is set when the expression is annotated with `turbopackIgnore`.
fn well_known_global<'a>(name: &str, ignore: bool) -> Option<JsValue<'a>> {
    Some(match name {
        "globalThis" => JsValue::WellKnownObject(WellKnownObjectKind::GlobalThis),
        "global" => JsValue::WellKnownObject(WellKnownObjectKind::NodeGlobal),
        "process" => JsValue::WellKnownObject(WellKnownObjectKind::NodeProcessModuleDefault),
        "Object" => JsValue::WellKnownObject(WellKnownObjectKind::ObjectConstructor),
        "Buffer" => JsValue::WellKnownObject(WellKnownObjectKind::NodeBuffer),
        "navigator" => JsValue::WellKnownObject(WellKnownObjectKind::Navigator),
        "URL" => JsValue::unknown_if(
            ignore,
            JsValue::WellKnownFunction(WellKnownFunctionKind::URLConstructor),
            true,
            rcstr!("ignored URL constructor"),
        ),
        "Worker" => JsValue::unknown_if(
            ignore,
            JsValue::WellKnownFunction(WellKnownFunctionKind::WorkerConstructor),
            true,
            rcstr!("ignored Worker constructor"),
        ),
        "SharedWorker" => JsValue::unknown_if(
            ignore,
            JsValue::WellKnownFunction(WellKnownFunctionKind::SharedWorkerConstructor),
            true,
            rcstr!("ignored SharedWorker constructor"),
        ),
        _ => return None,
    })
}

/// Returns the well-known value of a property of the global object, i.e. `globalThis.process` or
/// `global.process`.
///
/// TODO: Do this for the other globals from `well_known_global` as well (e.g.
/// `new globalThis.Worker()`, `new globalThis.URL()`, `globalThis.Buffer.from()`).
fn well_known_global_object_member<'a>(value: &JsValue<'a>) -> Option<JsValue<'a>> {
    let JsValue::Member(_, obj, prop) = value else {
        return None;
    };
    if !matches!(
        &**obj,
        JsValue::WellKnownObject(WellKnownObjectKind::GlobalThis | WellKnownObjectKind::NodeGlobal)
    ) {
        return None;
    }
    match prop.as_str()? {
        "process" => Some(JsValue::WellKnownObject(
            WellKnownObjectKind::NodeProcessModuleDefault,
        )),
        _ => None,
    }
}

/// Replaces a reference to a global with its well-known value, both as a free variable
/// (`process`) and as a property of the global object (`globalThis.process`, `global.process`).
///
/// A property of the global object is only replaced when it is used: as the object of a member
/// access or member call (`globalThis.process.env`, `globalThis.process.cwd()`), or as a callee.
/// Using the value would throw if it doesn't exist, so it's safe to assume it's the global.
/// The property itself (`globalThis.process`) is left as is, since it's commonly used for feature
/// detection (`if (globalThis.process)`) and the global might not exist at runtime. Folding it to
/// a well-known (always truthy) value would remove the fallback branch.
///
/// Unknown properties of the global object (e.g. `globalThis.foo`) are left as is too, so that
/// they keep their definable name and can still be replaced by compile-time defines.
///
/// Returns `true` when the value was modified.
pub fn replace_well_known_global<'a>(value: &mut JsValue<'a>, ignore: bool) -> bool {
    let used = match value {
        JsValue::FreeVar(name) => {
            return if let Some(replacement) = well_known_global(name, ignore) {
                *value = replacement;
                true
            } else {
                false
            };
        }
        JsValue::Member(_, obj, _) => &mut **obj,
        JsValue::MemberCall(_, list) => list.obj_mut(),
        JsValue::Call(_, list) | JsValue::New(_, list) => list.callee_mut(),
        _ => return false,
    };
    let Some(replacement) = well_known_global_object_member(used) else {
        return false;
    };
    *used = replacement;
    value.update_total_nodes();
    true
}

pub async fn well_known_function_call<'a>(
    arena: &'a ThreadLocal<Bump>,
    kind: WellKnownFunctionKind<'a>,
    _this: JsValue<'a>,
    args: BumpVec<'a, JsValue<'a>>,
    compile_time_info: Vc<CompileTimeInfo>,
    allow_project_root_tracing: bool,
) -> Result<JsValue<'a>> {
    Ok(match kind {
        WellKnownFunctionKind::ObjectAssign => object_assign(arena.get_or_default(), args),
        WellKnownFunctionKind::PathJoin => path_join(arena.get_or_default(), args),
        WellKnownFunctionKind::PathDirname => path_dirname(arena.get_or_default(), args),
        WellKnownFunctionKind::PathResolve(cwd) => path_resolve(
            arena.get_or_default(),
            cwd.clone_in(arena.get_or_default()),
            args,
        ),
        WellKnownFunctionKind::Import => import(arena.get_or_default(), args),
        WellKnownFunctionKind::Require => require(arena.get_or_default(), args),
        WellKnownFunctionKind::RequireContextRequire(value) => {
            require_context_require(arena.get_or_default(), value, args)?
        }
        WellKnownFunctionKind::RequireContextRequireKeys(value) => {
            require_context_require_keys(arena.get_or_default(), value, args)?
        }
        WellKnownFunctionKind::RequireContextRequireResolve(value) => {
            require_context_require_resolve(arena.get_or_default(), value, args)?
        }
        WellKnownFunctionKind::PathToFileUrl => path_to_file_url(arena.get_or_default(), args),
        WellKnownFunctionKind::OsArch => compile_time_info
            .environment()
            .compile_target()
            .await?
            .arch
            .as_str()
            .into(),
        WellKnownFunctionKind::OsPlatform => compile_time_info
            .environment()
            .compile_target()
            .await?
            .platform
            .as_str()
            .into(),
        WellKnownFunctionKind::ProcessCwd => {
            if allow_project_root_tracing
                && let Some(cwd) = &*compile_time_info.environment().cwd().await?
            {
                format!("/ROOT/{}", cwd.path).into()
            } else {
                JsValue::unknown(
                    JsValue::call_from_parts(
                        arena.get_or_default(),
                        JsValue::WellKnownFunction(kind),
                        args,
                    ),
                    true,
                    rcstr!("process.cwd is not specified in the environment"),
                )
            }
        }
        WellKnownFunctionKind::OsEndianness => compile_time_info
            .environment()
            .compile_target()
            .await?
            .endianness
            .as_str()
            .into(),
        WellKnownFunctionKind::NodeExpress => {
            JsValue::WellKnownObject(WellKnownObjectKind::NodeExpressApp)
        }
        // bypass
        WellKnownFunctionKind::NodeResolveFrom => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::NodeResolveFrom)
        }

        _ => JsValue::unknown(
            JsValue::call_from_parts(
                arena.get_or_default(),
                JsValue::WellKnownFunction(kind),
                args,
            ),
            true,
            rcstr!("unsupported function"),
        ),
    })
}

fn object_assign<'a>(arena: &'a Bump, args: BumpVec<'a, JsValue<'a>>) -> JsValue<'a> {
    if args.iter().all(|arg| matches!(arg, JsValue::Object { .. })) {
        if let Some(mut merged_object) = args.into_iter().reduce(|mut acc, cur| {
            if let JsValue::Object {
                parts, mutability, ..
            } = &mut acc
                && let JsValue::Object {
                    parts: next_parts,
                    mutability: next_mutability,
                    ..
                } = &cur
            {
                parts.extend(arena, next_parts.iter().map(|p| p.clone_in(arena)));
                mutability.merge_with(*next_mutability);
            }
            acc
        }) {
            merged_object.update_total_nodes();
            merged_object
        } else {
            JsValue::unknown(
                JsValue::call_from_iter(
                    arena,
                    JsValue::WellKnownFunction(WellKnownFunctionKind::ObjectAssign),
                    [],
                ),
                true,
                rcstr!("empty arguments for Object.assign"),
            )
        }
    } else {
        JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::ObjectAssign),
                args,
            ),
            true,
            rcstr!("only const object assign is supported"),
        )
    }
}

fn path_join<'a>(arena: &'a Bump, args: BumpVec<'a, JsValue<'a>>) -> JsValue<'a> {
    if args.is_empty() {
        return rcstr!(".").into();
    }
    let mut locked_prefix: SmallVec<[JsValue<'a>; 16]> = SmallVec::new();
    let mut segments: SmallVec<[JsValue<'a>; 16]> = SmallVec::new();
    for arg in args {
        let arg_parts = if let Some(str) = arg.as_str() {
            let split = str.split('/');
            Either::Left(split.map(|s| s.into()))
        } else {
            Either::Right(iter::once(arg))
        };
        for item in arg_parts {
            if let Some(str) = item.as_str() {
                match str {
                    "" | "." => {
                        if locked_prefix.is_empty() && segments.is_empty() {
                            locked_prefix.push(item);
                        }
                    }
                    ".." => {
                        if segments.pop().is_none() {
                            locked_prefix.push(item);
                        }
                    }
                    _ => segments.push(item),
                }
            } else {
                locked_prefix.append(&mut segments);
                locked_prefix.push(item);
            }
        }
    }
    locked_prefix.append(&mut segments);
    let mut iter = locked_prefix.into_iter();
    let first = iter.next().unwrap();
    let mut last_is_str = first.as_str().is_some();
    // `segments` is now empty; reuse it as the render buffer (`result`) for the
    // joined parts to avoid allocating a third vec.
    let mut result = segments;
    result.push(first);
    // When all dynamic parts after the last static part are empty at runtime,
    // `path.join` returns only the parts up to that static part, which may name a
    // file. This is the number of those parts, if that can happen.
    let mut empty_tail_len = None;
    for mut part in iter {
        let is_str = part.as_str().is_some();
        let may_be_empty = may_be_empty(&part);
        if !is_str {
            // `path.join` treats a leading `/` of a later part like a separator, so
            // drop it to avoid `dir//x`. (Constant parts were already split at `/`.)
            strip_leading_slash(arena, &mut part, false);
        }
        // A lone `""` stands for both an empty first argument (`path.join('', x)` is
        // relative) and the root (`path.join('/', x)` is absolute).
        let after_root_or_empty = matches!(&*result, [only] if only.as_str() == Some(""));
        if last_is_str && (is_str || !after_root_or_empty) {
            // A static part is always followed by a separator. Making it optional
            // before a dynamic part would let `dir<x>` also match sibling paths that
            // merely share the prefix, like `dir-other/file`.
            if !is_str {
                empty_tail_len = may_be_empty.then_some(result.len());
            }
            result.push(rcstr!("/").into());
            result.push(part);
        } else {
            // A dynamic part may be empty at runtime, in which case `path.join`
            // drops the separator after it.
            if !may_be_empty {
                empty_tail_len = None;
            }
            result.push(JsValue::alternatives(BumpVec::from_iter_in(
                arena,
                [rcstr!("/").into(), rcstr!("").into()],
            )));
            result.push(part);
        }
        last_is_str = is_str;
    }
    let joined = JsValue::concat(BumpVec::from_iter_in(
        arena,
        result.iter().map(|p| p.clone_in(arena)),
    ));
    match empty_tail_len {
        Some(len) => JsValue::alternatives(BumpVec::from_iter_in(
            arena,
            [
                joined,
                JsValue::concat(BumpVec::from_iter_in(arena, result.drain(..len))),
            ],
        )),
        None => joined,
    }
}

/// Whether a `path.join` argument may be an empty string at runtime.
fn may_be_empty(part: &JsValue<'_>) -> bool {
    part.as_str().is_none_or(str::is_empty)
        && part.is_truthy() != Some(true)
        && part.is_empty_string() != Some(false)
}

/// Removes leading `/`s from a dynamic `path.join` argument, including from each
/// of its alternatives. With `optional`, the value may also be preceded by a
/// non-empty string (e.g. `x` in `` `${x}/file` ``), so the `/`s are kept as
/// an alternative. Returns whether anything was changed.
fn strip_leading_slash<'a>(arena: &'a Bump, part: &mut JsValue<'a>, optional: bool) -> bool {
    let stripped = match part {
        JsValue::Concat(_, parts) => {
            let mut optional = optional;
            let mut stripped = false;
            for part in parts.iter_mut() {
                let empty = part.is_empty_string();
                let may_be_empty = may_be_empty(part);
                stripped |= strip_leading_slash(arena, part, optional);
                if !may_be_empty {
                    break;
                }
                // The following parts may also start the value, e.g. when `x` is
                // empty in `` `${x}/file` ``.
                optional |= empty != Some(true);
            }
            stripped
        }
        JsValue::Alternatives {
            values,
            logical_property,
            ..
        } => {
            let mut stripped = false;
            for value in values.iter_mut() {
                stripped |= strip_leading_slash(arena, value, optional);
            }
            if stripped {
                // E.g. `'/'` is truthy, but `''` is not.
                *logical_property = None;
            }
            stripped
        }
        _ => {
            if let Some(rest) = part
                .as_str()
                .and_then(|s| s.starts_with('/').then(|| s.trim_start_matches('/')))
                .map(JsValue::from)
            {
                *part = if optional {
                    JsValue::alternatives(BumpVec::from_iter_in(arena, [take(part), rest]))
                } else {
                    rest
                };
                return true;
            }
            false
        }
    };
    if stripped {
        part.update_total_nodes();
        part.normalize_shallow(arena);
    }
    stripped
}

fn path_resolve<'a>(
    arena: &'a Bump,
    cwd: JsValue<'a>,
    mut args: BumpVec<'a, JsValue<'a>>,
) -> JsValue<'a> {
    // If no path segments are passed, `path.resolve()` will return the absolute
    // path of the current working directory.
    if args.is_empty() {
        return JsValue::unknown_empty(false, rcstr!("cwd is not static analyzable"));
    }
    if args.len() == 1 {
        return args.into_iter().next().unwrap();
    }

    // path.resolve stops at the string starting with `/`
    for (idx, arg) in args.iter().enumerate().rev() {
        if idx != 0
            && let Some(str) = arg.as_str()
            && str.starts_with('/')
        {
            return path_resolve(arena, cwd, args.split_off(arena, idx));
        }
    }

    let mut results_final: SmallVec<[JsValue<'a>; 16]> = SmallVec::new();
    let mut results: SmallVec<[JsValue<'a>; 16]> = SmallVec::new();
    for arg in args {
        let arg_parts = if let Some(str) = arg.as_str() {
            let split = str.split('/');
            Either::Left(split.map(|s| s.into()))
        } else {
            Either::Right(iter::once(arg))
        };
        for item in arg_parts {
            if let Some(str) = item.as_str() {
                match str {
                    "" | "." => {
                        if results_final.is_empty() && results.is_empty() {
                            results_final.push(item);
                        }
                    }
                    ".." => {
                        if results.pop().is_none() {
                            results_final.push(item);
                        }
                    }
                    _ => results.push(item),
                }
            } else {
                results_final.append(&mut results);
                results_final.push(item);
            }
        }
    }
    results_final.append(&mut results);
    let mut iter = results_final.into_iter();
    let first = iter.next().unwrap();

    let is_already_absolute =
        first.is_empty_string() == Some(true) || first.starts_with("/") == Some(true);

    let mut last_was_str = first.as_str().is_some();

    if !is_already_absolute {
        results.push(cwd);
    }

    results.push(first);
    for part in iter {
        let is_str = part.as_str().is_some();
        if last_was_str && is_str {
            results.push(rcstr!("/").into());
        } else {
            results.push(JsValue::alternatives(BumpVec::from_iter_in(
                arena,
                [rcstr!("/").into(), rcstr!("").into()],
            )));
        }
        results.push(part);
        last_was_str = is_str;
    }

    JsValue::concat(BumpVec::from_iter_in(arena, results))
}

fn path_dirname<'a>(arena: &'a Bump, mut args: BumpVec<'a, JsValue<'a>>) -> JsValue<'a> {
    if let Some(arg) = args.iter_mut().next() {
        if let Some(str) = arg.as_str() {
            if let Some(i) = str.rfind('/') {
                return JsValue::Constant(ConstantValue::Str(str[..i].to_string().into()));
            } else {
                return JsValue::Constant(ConstantValue::Str(rcstr!("").into()));
            }
        } else if let JsValue::Concat(_, items) = arg
            && let Some(last) = items.last_mut()
            && let Some(str) = last.as_str()
            && let Some(i) = str.rfind('/')
        {
            *last = JsValue::Constant(ConstantValue::Str(str[..i].to_string().into()));
            return take(arg);
        }
    }
    JsValue::unknown(
        JsValue::call_from_parts(
            arena,
            JsValue::WellKnownFunction(WellKnownFunctionKind::PathDirname),
            args,
        ),
        true,
        rcstr!("path.dirname with unsupported arguments"),
    )
}

/// Resolve the contents of an import call, throwing errors
/// if we come across any unsupported syntax.
pub fn import<'a>(arena: &'a Bump, args: BumpVec<'a, JsValue<'a>>) -> JsValue<'a> {
    match &args[..] {
        [JsValue::Constant(ConstantValue::Str(v))] => JsValue::promise(
            arena,
            JsValue::Module(ModuleValue {
                module: v.as_atom().into_owned().into(),
                annotations: None,
                analyze_for_constants: false,
                reference: None,
            }),
        ),
        _ => JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::Import),
                args,
            ),
            true,
            rcstr!("only a single constant argument is supported"),
        ),
    }
}

/// Resolve the contents of a require call, throwing errors
/// if we come across any unsupported syntax.
fn require<'a>(arena: &'a Bump, args: BumpVec<'a, JsValue<'a>>) -> JsValue<'a> {
    if args.len() == 1 {
        if let Some(s) = args[0].as_str() {
            JsValue::Module(ModuleValue {
                module: s.into(),
                annotations: None,
                analyze_for_constants: false,
                reference: None,
            })
        } else {
            JsValue::unknown(
                JsValue::call_from_parts(
                    arena,
                    JsValue::WellKnownFunction(WellKnownFunctionKind::Require),
                    args,
                ),
                true,
                rcstr!("only constant argument is supported"),
            )
        }
    } else {
        JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::Require),
                args,
            ),
            true,
            rcstr!("only a single argument is supported"),
        )
    }
}

/// (try to) statically evaluate `require.context(...)()`
fn require_context_require<'a>(
    arena: &'a Bump,
    val: Box<RequireContextValue>,
    args: BumpVec<'a, JsValue<'a>>,
) -> Result<JsValue<'a>> {
    if args.is_empty() {
        return Ok(JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequire(val)),
                args,
            ),
            true,
            rcstr!(
                "require.context(...).require() requires an argument specifying the module path"
            ),
        ));
    }

    let Some(s) = args[0].as_str() else {
        return Ok(JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequire(val)),
                args,
            ),
            true,
            rcstr!(
                "require.context(...).require() only accepts a single, constant string argument"
            ),
        ));
    };

    let Some(m) = val.0.get(s) else {
        return Ok(JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequire(val)),
                args,
            ),
            true,
            rcstr!(
                "require.context(...).require() can only be called with an argument that's in the \
                 context"
            ),
        ));
    };

    Ok(JsValue::Module(ModuleValue {
        module: m.to_string().into(),
        annotations: None,
        analyze_for_constants: false,
        reference: None,
    }))
}

/// (try to) statically evaluate `require.context(...).keys()`
fn require_context_require_keys<'a>(
    arena: &'a Bump,
    val: Box<RequireContextValue>,
    args: BumpVec<'a, JsValue<'a>>,
) -> Result<JsValue<'a>> {
    Ok(if args.is_empty() {
        JsValue::array(BumpVec::from_iter_in(
            arena,
            val.0.keys().cloned().map(|k| k.into()),
        ))
    } else {
        JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequireKeys(val)),
                args,
            ),
            true,
            rcstr!("require.context(...).keys() does not accept arguments"),
        )
    })
}

/// (try to) statically evaluate `require.context(...).resolve()`
fn require_context_require_resolve<'a>(
    arena: &'a Bump,
    val: Box<RequireContextValue>,
    args: BumpVec<'a, JsValue<'a>>,
) -> Result<JsValue<'a>> {
    if args.len() != 1 {
        return Ok(JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequireResolve(
                    val,
                )),
                args,
            ),
            true,
            rcstr!(
                "require.context(...).resolve() only accepts a single, constant string argument"
            ),
        ));
    }

    let Some(s) = args[0].as_str() else {
        return Ok(JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequireResolve(
                    val,
                )),
                args,
            ),
            true,
            rcstr!(
                "require.context(...).resolve() only accepts a single, constant string argument"
            ),
        ));
    };

    let Some(m) = val.0.get(s) else {
        return Ok(JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequireResolve(
                    val,
                )),
                args,
            ),
            true,
            rcstr!(
                "require.context(...).resolve() can only be called with an argument that's in the \
                 context"
            ),
        ));
    };

    Ok(m.as_str().into())
}

fn path_to_file_url<'a>(arena: &'a Bump, args: BumpVec<'a, JsValue<'a>>) -> JsValue<'a> {
    if args.len() == 1 {
        if let Some(path) = args[0].as_str() {
            Url::from_file_path(path)
                .map(|url| JsValue::Url(String::from(url).into(), JsValueUrlKind::Absolute))
                .unwrap_or_else(|_| {
                    JsValue::unknown(
                        JsValue::call_from_parts(
                            arena,
                            JsValue::WellKnownFunction(WellKnownFunctionKind::PathToFileUrl),
                            args,
                        ),
                        true,
                        rcstr!("url not parseable: path is relative or has an invalid prefix"),
                    )
                })
        } else {
            JsValue::unknown(
                JsValue::call_from_parts(
                    arena,
                    JsValue::WellKnownFunction(WellKnownFunctionKind::PathToFileUrl),
                    args,
                ),
                true,
                rcstr!("only constant argument is supported"),
            )
        }
    } else {
        JsValue::unknown(
            JsValue::call_from_parts(
                arena,
                JsValue::WellKnownFunction(WellKnownFunctionKind::PathToFileUrl),
                args,
            ),
            true,
            rcstr!("only a single argument is supported"),
        )
    }
}

fn well_known_function_member<'a>(
    arena: &'a Bump,
    kind: WellKnownFunctionKind<'a>,
    prop: JsValue<'a>,
) -> (JsValue<'a>, Modified) {
    let new_value = match (kind, prop.as_str()) {
        (WellKnownFunctionKind::Require, Some("resolve")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::RequireResolve)
        }
        (WellKnownFunctionKind::Require, Some("cache")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::RequireCache)
        }
        (WellKnownFunctionKind::Require, Some("context")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContext)
        }
        (WellKnownFunctionKind::RequireContextRequire(val), Some("resolve")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequireResolve(val))
        }
        (WellKnownFunctionKind::RequireContextRequire(val), Some("keys")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::RequireContextRequireKeys(val))
        }
        (WellKnownFunctionKind::NodeStrongGlobalize, Some("SetRootDir")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::NodeStrongGlobalizeSetRootDir)
        }
        (WellKnownFunctionKind::NodeResolveFrom, Some("silent")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::NodeResolveFrom)
        }
        (WellKnownFunctionKind::Import, Some("meta")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::ImportMeta)
        }
        (
            WellKnownFunctionKind::HasOwnProperty
            | WellKnownFunctionKind::PropertyIsEnumerable
            | WellKnownFunctionKind::ValueOf,
            Some("call"),
        ) => JsValue::WellKnownFunction(WellKnownFunctionKind::FunctionCall),
        #[allow(unreachable_patterns)]
        (kind, _) => {
            return (
                JsValue::member(arena, JsValue::WellKnownFunction(kind), prop),
                Modified::No,
            );
        }
    };
    (new_value, Modified::Yes)
}

async fn well_known_object_member<'a>(
    arena: &'a ThreadLocal<Bump>,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
    compile_time_info: Vc<CompileTimeInfo>,
) -> Result<(JsValue<'a>, Modified)> {
    let new_value = match kind {
        WellKnownObjectKind::ObjectConstructor => global_object(arena.get_or_default(), prop),
        WellKnownObjectKind::PathModule | WellKnownObjectKind::PathModuleDefault => {
            path_module_member(arena, kind, prop, compile_time_info).await?
        }
        WellKnownObjectKind::FsModule
        | WellKnownObjectKind::FsModuleDefault
        | WellKnownObjectKind::FsModulePromises
        | WellKnownObjectKind::GracefulFsModule
        | WellKnownObjectKind::GracefulFsModuleDefault => {
            fs_module_member(arena.get_or_default(), kind, prop)
        }
        WellKnownObjectKind::FsExtraModule | WellKnownObjectKind::FsExtraModuleDefault => {
            fs_extra_module_member(arena.get_or_default(), kind, prop)
        }
        WellKnownObjectKind::ModuleModule | WellKnownObjectKind::ModuleModuleDefault => {
            module_module_member(arena.get_or_default(), kind, prop)
        }
        WellKnownObjectKind::UrlModule | WellKnownObjectKind::UrlModuleDefault => {
            url_module_member(arena.get_or_default(), kind, prop)
        }
        WellKnownObjectKind::WorkerThreadsModule
        | WellKnownObjectKind::WorkerThreadsModuleDefault => {
            worker_threads_module_member(arena.get_or_default(), kind, prop)
        }
        WellKnownObjectKind::ChildProcessModule
        | WellKnownObjectKind::ChildProcessModuleDefault => {
            child_process_module_member(arena.get_or_default(), kind, prop)
        }
        WellKnownObjectKind::OsModule | WellKnownObjectKind::OsModuleDefault => {
            os_module_member(arena.get_or_default(), kind, prop)
        }
        WellKnownObjectKind::NodeProcessModule | WellKnownObjectKind::NodeProcessModuleDefault => {
            node_process_member(arena, kind, prop, compile_time_info).await?
        }
        WellKnownObjectKind::NodeProcessEnv => {
            let method = prop.as_str().and_then(object_prototype_method);
            match method {
                Some(func) => {
                    let arena = arena.get_or_default();
                    JsValue::alternatives(BumpVec::from_iter_in(
                        arena,
                        [
                            JsValue::WellKnownFunction(func),
                            // An env var with the same name would shadow the method
                            JsValue::unknown(
                                JsValue::member(arena, JsValue::WellKnownObject(kind), prop),
                                false,
                                rcstr!("could also be an env var"),
                            ),
                        ],
                    ))
                }
                None => {
                    return Ok((
                        JsValue::member(
                            arena.get_or_default(),
                            JsValue::WellKnownObject(kind),
                            prop,
                        ),
                        Modified::No,
                    ));
                }
            }
        }
        WellKnownObjectKind::ObjectPrototype => {
            match prop.as_str().and_then(object_prototype_method) {
                Some(func) => JsValue::WellKnownFunction(func),
                None => JsValue::unknown(
                    JsValue::member(arena.get_or_default(), JsValue::WellKnownObject(kind), prop),
                    true,
                    rcstr!("unsupported property on Object.prototype"),
                ),
            }
        }
        WellKnownObjectKind::NodePreGyp => node_pre_gyp(arena.get_or_default(), prop),
        WellKnownObjectKind::NodeExpressApp => express(arena.get_or_default(), prop),
        WellKnownObjectKind::NodeProtobufLoader => protobuf_loader(arena.get_or_default(), prop),
        WellKnownObjectKind::ImportMeta => match prop.as_str() {
            Some("env") => JsValue::WellKnownObject(WellKnownObjectKind::ImportMetaEnv),
            // import.meta.turbopackHot is the ESM equivalent of module.hot for HMR
            Some("turbopackHot") if compile_time_info.await?.hot_module_replacement_enabled => {
                JsValue::WellKnownObject(WellKnownObjectKind::ModuleHot)
            }
            // import.meta.glob is the Vite-compatible glob import.
            // Note: import.meta.globEager() (removed in Vite 3) is intentionally
            // not supported. Users should migrate to import.meta.glob('...', { eager: true }).
            Some("glob") => JsValue::WellKnownFunction(WellKnownFunctionKind::ImportMetaGlob),
            _ => {
                return Ok((
                    JsValue::member(arena.get_or_default(), JsValue::WellKnownObject(kind), prop),
                    Modified::No,
                ));
            }
        },
        WellKnownObjectKind::ImportMetaEnv => {
            let compile_time_info = compile_time_info.await?;
            let mode = compile_time_info
                .defines
                .read_process_env(rcstr!("NODE_ENV"))
                .owned()
                .await?
                .unwrap_or_else(|| rcstr!("development"));
            let is_prod = mode == "production";

            match prop.as_str() {
                Some("MODE") => JsValue::from(mode),
                Some("PROD") => JsValue::from(ConstantValue::from(is_prod)),
                Some("DEV") => JsValue::from(ConstantValue::from(!is_prod)),
                Some("BASE_URL") => {
                    JsValue::from(compile_time_info.import_meta_env_base_url.clone())
                }
                Some("SSR") => JsValue::from(ConstantValue::from(matches!(
                    *compile_time_info.environment.rendering().await?,
                    Rendering::Server
                ))),
                Some(_) => JsValue::Constant(ConstantValue::Undefined),
                None => {
                    return Ok((
                        JsValue::member(
                            arena.get_or_default(),
                            JsValue::WellKnownObject(kind),
                            prop,
                        ),
                        Modified::No,
                    ));
                }
            }
        }
        WellKnownObjectKind::ModuleHot => match prop.as_str() {
            Some("accept") => JsValue::WellKnownFunction(WellKnownFunctionKind::ModuleHotAccept),
            Some("decline") => JsValue::WellKnownFunction(WellKnownFunctionKind::ModuleHotDecline),
            _ => {
                return Ok((
                    JsValue::unknown(
                        JsValue::member(
                            arena.get_or_default(),
                            JsValue::WellKnownObject(kind),
                            prop,
                        ),
                        true,
                        rcstr!("unsupported property on module.hot"),
                    ),
                    Modified::Yes,
                ));
            }
        },
        WellKnownObjectKind::Navigator => match prop.as_str() {
            Some("serviceWorker") => {
                JsValue::WellKnownObject(WellKnownObjectKind::NavigatorServiceWorker)
            }
            _ => {
                return Ok((
                    JsValue::member(arena.get_or_default(), JsValue::WellKnownObject(kind), prop),
                    Modified::No,
                ));
            }
        },
        WellKnownObjectKind::NavigatorServiceWorker => match prop.as_str() {
            Some("register") => {
                JsValue::WellKnownFunction(WellKnownFunctionKind::ServiceWorkerRegister)
            }
            _ => {
                return Ok((
                    JsValue::member(arena.get_or_default(), JsValue::WellKnownObject(kind), prop),
                    Modified::No,
                ));
            }
        },
        #[allow(unreachable_patterns)]
        _ => {
            return Ok((
                JsValue::member(arena.get_or_default(), JsValue::WellKnownObject(kind), prop),
                Modified::No,
            ));
        }
    };
    Ok((new_value, Modified::Yes))
}

fn global_object<'a>(arena: &'a Bump, prop: JsValue<'a>) -> JsValue<'a> {
    match prop.as_str() {
        Some("assign") => JsValue::WellKnownFunction(WellKnownFunctionKind::ObjectAssign),
        Some("hasOwn") => JsValue::alternatives(BumpVec::from_iter_in(
            arena,
            [
                JsValue::WellKnownFunction(WellKnownFunctionKind::ObjectHasOwn),
                // `Object.hasOwn` is missing in older runtimes, so feature checks like
                // `Object.hasOwn || fallback` must not be folded
                JsValue::unknown(
                    JsValue::member(
                        arena,
                        JsValue::WellKnownObject(WellKnownObjectKind::ObjectConstructor),
                        prop,
                    ),
                    true,
                    rcstr!("might not be supported by the runtime"),
                ),
            ],
        )),
        Some("prototype") => JsValue::WellKnownObject(WellKnownObjectKind::ObjectPrototype),
        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::ObjectConstructor),
                prop,
            ),
            true,
            rcstr!("unsupported property on global Object"),
        ),
    }
}

async fn path_module_member<'a>(
    arena: &'a ThreadLocal<Bump>,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
    compile_time_info: Vc<CompileTimeInfo>,
) -> Result<JsValue<'a>> {
    Ok(match (kind, prop.as_str()) {
        (.., Some("join")) => JsValue::WellKnownFunction(WellKnownFunctionKind::PathJoin),
        (.., Some("dirname")) => JsValue::WellKnownFunction(WellKnownFunctionKind::PathDirname),
        (.., Some("resolve")) => {
            // cwd is added while resolving in references.rs
            JsValue::WellKnownFunction(WellKnownFunctionKind::PathResolve(
                arena.get_or_default().alloc(JsValue::from("")),
            ))
        }
        (.., Some("sep")) => compile_time_info
            .environment()
            .compile_target()
            .await?
            .platform
            .path_separator()
            .into(),
        (WellKnownObjectKind::PathModule, Some("default")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::PathModuleDefault)
        }
        _ => JsValue::unknown(
            JsValue::member(
                arena.get_or_default(),
                JsValue::WellKnownObject(WellKnownObjectKind::PathModule),
                prop,
            ),
            true,
            rcstr!("unsupported property on Node.js path module"),
        ),
    })
}

fn fs_module_member<'a>(
    arena: &'a Bump,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
) -> JsValue<'a> {
    if let Some(word) = prop.as_str() {
        match (kind, word) {
            (
                ..,
                "realpath" | "realpathSync" | "stat" | "statSync" | "existsSync"
                | "createReadStream" | "exists" | "open" | "openSync" | "readFile" | "readFileSync",
            ) => {
                return JsValue::WellKnownFunction(WellKnownFunctionKind::FsReadMethod(
                    word.into(),
                ));
            }
            (.., "readdir" | "readdirSync") => {
                return JsValue::WellKnownFunction(WellKnownFunctionKind::FsReadDir);
            }
            (WellKnownObjectKind::FsModule | WellKnownObjectKind::FsModuleDefault, "promises") => {
                return JsValue::WellKnownObject(WellKnownObjectKind::FsModulePromises);
            }
            (WellKnownObjectKind::FsModule, "default") => {
                return JsValue::WellKnownObject(WellKnownObjectKind::FsModuleDefault);
            }
            _ => {}
        }
    }
    JsValue::unknown(
        JsValue::member(
            arena,
            JsValue::WellKnownObject(WellKnownObjectKind::FsModule),
            prop,
        ),
        true,
        rcstr!("unsupported property on Node.js fs module"),
    )
}

fn fs_extra_module_member<'a>(
    arena: &'a Bump,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
) -> JsValue<'a> {
    if let Some(word) = prop.as_str() {
        match (kind, word) {
            // regular fs methods
            (
                ..,
                "realpath" | "realpathSync" | "stat" | "statSync" | "existsSync"
                | "createReadStream" | "exists" | "open" | "openSync" | "readFile" | "readFileSync",
            ) => {
                return JsValue::WellKnownFunction(WellKnownFunctionKind::FsReadMethod(
                    word.into(),
                ));
            }
            (.., "readdir" | "readdirSync") => {
                return JsValue::WellKnownFunction(WellKnownFunctionKind::FsReadDir);
            }
            // fs-extra specific
            (
                ..,
                "pathExists" | "pathExistsSync" | "readJson" | "readJSON" | "readJsonSync"
                | "readJSONSync",
            ) => {
                return JsValue::WellKnownFunction(WellKnownFunctionKind::FsReadMethod(
                    word.into(),
                ));
            }
            (WellKnownObjectKind::FsExtraModule, "default") => {
                return JsValue::WellKnownObject(WellKnownObjectKind::FsExtraModuleDefault);
            }
            _ => {}
        }
    }
    JsValue::unknown(
        JsValue::member(
            arena,
            JsValue::WellKnownObject(WellKnownObjectKind::FsExtraModule),
            prop,
        ),
        true,
        rcstr!("unsupported property on fs-extra module"),
    )
}

fn module_module_member<'a>(
    arena: &'a Bump,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
) -> JsValue<'a> {
    match (kind, prop.as_str()) {
        (.., Some("createRequire")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::CreateRequire)
        }
        (WellKnownObjectKind::ModuleModule, Some("default")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::ModuleModuleDefault)
        }
        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::ModuleModule),
                prop,
            ),
            true,
            rcstr!("unsupported property on Node.js `module` module"),
        ),
    }
}

fn url_module_member<'a>(
    arena: &'a Bump,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
) -> JsValue<'a> {
    match (kind, prop.as_str()) {
        (.., Some("pathToFileURL")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::PathToFileUrl)
        }
        (WellKnownObjectKind::UrlModule, Some("default")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::UrlModuleDefault)
        }
        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::UrlModule),
                prop,
            ),
            true,
            rcstr!("unsupported property on Node.js url module"),
        ),
    }
}

fn worker_threads_module_member<'a>(
    arena: &'a Bump,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
) -> JsValue<'a> {
    match (kind, prop.as_str()) {
        (.., Some("Worker")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::NodeWorkerConstructor)
        }
        (WellKnownObjectKind::WorkerThreadsModule, Some("default")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::WorkerThreadsModuleDefault)
        }
        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::WorkerThreadsModule),
                prop,
            ),
            true,
            rcstr!("unsupported property on Node.js worker_threads module"),
        ),
    }
}

fn child_process_module_member<'a>(
    arena: &'a Bump,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
) -> JsValue<'a> {
    let prop_str = prop.as_str();
    match (kind, prop_str) {
        (.., Some("spawn" | "spawnSync" | "execFile" | "execFileSync")) => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::ChildProcessSpawnMethod(
                prop_str.unwrap().into(),
            ))
        }
        (.., Some("fork")) => JsValue::WellKnownFunction(WellKnownFunctionKind::ChildProcessFork),
        (WellKnownObjectKind::ChildProcessModule, Some("default")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::ChildProcessModuleDefault)
        }

        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::ChildProcessModule),
                prop,
            ),
            true,
            rcstr!("unsupported property on Node.js child_process module"),
        ),
    }
}

fn os_module_member<'a>(
    arena: &'a Bump,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
) -> JsValue<'a> {
    match (kind, prop.as_str()) {
        (.., Some("platform")) => JsValue::WellKnownFunction(WellKnownFunctionKind::OsPlatform),
        (.., Some("arch")) => JsValue::WellKnownFunction(WellKnownFunctionKind::OsArch),
        (.., Some("endianness")) => JsValue::WellKnownFunction(WellKnownFunctionKind::OsEndianness),
        (WellKnownObjectKind::OsModule, Some("default")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::OsModuleDefault)
        }
        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::OsModule),
                prop,
            ),
            true,
            rcstr!("unsupported property on Node.js os module"),
        ),
    }
}

async fn node_process_member<'a>(
    arena: &'a ThreadLocal<Bump>,
    kind: WellKnownObjectKind,
    prop: JsValue<'a>,
    compile_time_info: Vc<CompileTimeInfo>,
) -> Result<JsValue<'a>> {
    Ok(match (&kind, prop.as_str()) {
        (WellKnownObjectKind::NodeProcessModule, Some("default")) => {
            JsValue::WellKnownObject(WellKnownObjectKind::NodeProcessModuleDefault)
        }
        (.., Some("arch")) => compile_time_info
            .environment()
            .compile_target()
            .await?
            .arch
            .as_str()
            .into(),
        (.., Some("platform")) => compile_time_info
            .environment()
            .compile_target()
            .await?
            .platform
            .as_str()
            .into(),
        (.., Some("cwd")) => JsValue::WellKnownFunction(WellKnownFunctionKind::ProcessCwd),
        (.., Some("argv")) => JsValue::WellKnownObject(WellKnownObjectKind::NodeProcessArgv),
        (.., Some("env")) => JsValue::WellKnownObject(WellKnownObjectKind::NodeProcessEnv),
        _ => JsValue::unknown(
            JsValue::member(arena.get_or_default(), JsValue::WellKnownObject(kind), prop),
            true,
            rcstr!("unsupported property on Node.js process object"),
        ),
    })
}

/// The `Object.prototype` methods that are modeled as well-known functions. They are also
/// inherited by `process.env` (unless there is an env var with that name).
fn object_prototype_method<'a>(prop: &str) -> Option<WellKnownFunctionKind<'a>> {
    match prop {
        "hasOwnProperty" => Some(WellKnownFunctionKind::HasOwnProperty),
        "propertyIsEnumerable" => Some(WellKnownFunctionKind::PropertyIsEnumerable),
        "valueOf" => Some(WellKnownFunctionKind::ValueOf),
        _ => None,
    }
}

fn node_pre_gyp<'a>(arena: &'a Bump, prop: JsValue<'a>) -> JsValue<'a> {
    match prop.as_str() {
        Some("find") => JsValue::WellKnownFunction(WellKnownFunctionKind::NodePreGypFind),
        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::NodePreGyp),
                prop,
            ),
            true,
            rcstr!("unsupported property on @mapbox/node-pre-gyp module"),
        ),
    }
}

fn express<'a>(arena: &'a Bump, prop: JsValue<'a>) -> JsValue<'a> {
    match prop.as_str() {
        Some("set") => JsValue::WellKnownFunction(WellKnownFunctionKind::NodeExpressSet),
        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::NodeExpressApp),
                prop,
            ),
            true,
            rcstr!("unsupported property on require('express')() object"),
        ),
    }
}

fn protobuf_loader<'a>(arena: &'a Bump, prop: JsValue<'a>) -> JsValue<'a> {
    match prop.as_str() {
        Some("load") | Some("loadSync") => {
            JsValue::WellKnownFunction(WellKnownFunctionKind::NodeProtobufLoad)
        }
        _ => JsValue::unknown(
            JsValue::member(
                arena,
                JsValue::WellKnownObject(WellKnownObjectKind::NodeProtobufLoader),
                prop,
            ),
            true,
            rcstr!("unsupported property on require('@grpc/proto-loader') object"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use bumpalo::Bump;

    use super::path_join;
    use crate::{
        analyzer::{BumpVec, JsValue},
        utils::js_value_to_pattern,
    };

    /// Renders the result of [`path_join`] into a single `String`.
    ///
    /// `path_join` returns a [`JsValue::Concat`] of the resulting path segments
    /// interleaved with `/` separators (or a bare [`JsValue::Constant`] for the
    /// empty-args case). When every input is a constant string the entire result
    /// is made of constant strings, so we can flatten it back into the joined
    /// path by concatenating each leaf. This avoids relying on `normalize`, which
    /// would collapse a result of `""` into an empty `Concat` rather than a
    /// `Constant`.
    ///
    /// For non-constant inputs the result also contains [`JsValue::FreeVar`]
    /// leaves and `"/"`-or-`""` separator [`JsValue::Alternatives`]; we render a
    /// free var as its name and pick the first (`"/"`) option of a separator so
    /// the rendering stays deterministic.
    fn render(value: &JsValue<'_>) -> String {
        match value {
            JsValue::Concat(_, parts) => parts.iter().map(render).collect(),
            JsValue::Alternatives { values, .. } => render(&values[0]),
            JsValue::FreeVar(name) => name.to_string(),
            other => other
                .as_str()
                .expect("path_join over constant strings should yield constant strings")
                .to_string(),
        }
    }

    /// Calls `path_join` with the given string segments and returns the joined
    /// path as a `String`.
    fn join(arena: &Bump, segments: &[&str]) -> String {
        let args = BumpVec::from_iter_in(arena, segments.iter().map(|s| JsValue::from(*s)));
        render(&path_join(arena, args))
    }

    /// Cases where `path_join`'s static-analysis result matches the runtime
    /// behaviour of Node's `path.posix.join`.
    ///
    /// Mirrors the `joinTests` table in Node's `test/parallel/test-path-join.js`:
    /// <https://github.com/nodejs/node/blob/main/test/parallel/test-path-join.js>
    #[test]
    fn matches_node_path_posix_join() {
        let arena = Bump::new();

        assert_eq!(join(&arena, &[]), ".");
        assert_eq!(join(&arena, &["/.", "x/b", "..", "/b/c.js"]), "/x/b/c.js");
        assert_eq!(join(&arena, &["foo", "../../../bar"]), "../../bar");
        assert_eq!(join(&arena, &["foo/", "../../../bar"]), "../../bar");
        assert_eq!(join(&arena, &["foo/x", "../../../bar"]), "../bar");
        assert_eq!(join(&arena, &["foo/x", "./bar"]), "foo/x/bar");
        assert_eq!(join(&arena, &["foo/x/", "./bar"]), "foo/x/bar");
        assert_eq!(join(&arena, &["foo/x/", ".", "bar"]), "foo/x/bar");
        assert_eq!(join(&arena, &[".", ".", "."]), ".");
        assert_eq!(join(&arena, &[".", "./", "."]), ".");
        assert_eq!(join(&arena, &[".", "/./", "."]), ".");
        assert_eq!(join(&arena, &[".", "/////./", "."]), ".");
        assert_eq!(join(&arena, &["."]), ".");
        assert_eq!(join(&arena, &["foo", "/bar"]), "foo/bar");
        assert_eq!(join(&arena, &["", "/foo"]), "/foo");
        assert_eq!(join(&arena, &["", "", "/foo"]), "/foo");
        assert_eq!(join(&arena, &["foo", ""]), "foo");
        assert_eq!(join(&arena, &["foo", "", "/bar"]), "foo/bar");
        assert_eq!(join(&arena, &[" /foo"]), " /foo");
        assert_eq!(join(&arena, &[" ", "foo"]), " /foo");
        assert_eq!(join(&arena, &[" ", "."]), " ");
        assert_eq!(join(&arena, &[" ", ""]), " ");
        assert_eq!(join(&arena, &["/", "foo"]), "/foo");
        assert_eq!(join(&arena, &["/", "/foo"]), "/foo");
        assert_eq!(join(&arena, &["/", "//foo"]), "/foo");
        assert_eq!(join(&arena, &["/", "", "/foo"]), "/foo");
        assert_eq!(join(&arena, &["", "/", "foo"]), "/foo");
        assert_eq!(join(&arena, &["", "/", "/foo"]), "/foo");
    }

    /// `..` cancels the most recent entry on the poppable `segments` stack.
    #[test]
    fn dotdot_pops_from_segments() {
        let arena = Bump::new();

        assert_eq!(join(&arena, &["foo/bar/baz", "../.."]), "foo");
        assert_eq!(join(&arena, &["a/b", ".."]), "a");
        assert_eq!(join(&arena, &["a/b/c/d", "../../.."]), "a");
        // The `..` only pops what is currently on the stack.
        assert_eq!(join(&arena, &["a/b", "../../c"]), "c");
    }

    /// When `segments` is empty there is nothing to pop, so `..` is committed to
    /// `locked_prefix` instead. Once there it can no longer be cancelled, which
    /// is why `..` is not clamped at the root.
    #[test]
    fn unpoppable_dotdot_is_locked_into_prefix() {
        let arena = Bump::new();

        assert_eq!(join(&arena, &["../../foo"]), "../../foo");
        // The leading `..` is locked into the prefix; the later `foo/..` cancels
        // within `segments`, leaving only the locked `..`.
        assert_eq!(join(&arena, &["..", "foo", ".."]), "..");
        // `..` past an absolute root accumulates rather than being clamped.
        assert_eq!(join(&arena, &["/foo", "../../bar"]), "/../bar");
    }

    /// A leading `.` (or empty segment) is locked into `locked_prefix`, but only
    /// while both stacks are still empty — interior `.`/empty segments are
    /// dropped.
    #[test]
    fn leading_dot_is_locked_but_interior_is_dropped() {
        let arena = Bump::new();

        assert_eq!(join(&arena, &["./foo", ".", "bar"]), "./foo/bar");
        assert_eq!(join(&arena, &["foo/x", ".", "bar"]), "foo/x/bar");
        assert_eq!(join(&arena, &[".", ".", "."]), ".");
    }

    /// Cases where `path_join`'s static-analysis result diverges from Node's
    /// `path.posix.join`. These all involve absolute paths (a leading `/`) or
    /// empty-string inputs, which the static analysis does not model the same way
    /// Node does at runtime.
    ///
    /// The assertions below are intentionally commented out — they describe the
    /// behaviour we would want to match (Node's computed value) but which
    /// `path_join` does not currently produce. The trailing comment on each line
    /// records what `path_join` returns today.
    ///
    /// Mirrors additional rows of the `joinTests` table in Node's
    /// `test/parallel/test-path-join.js`:
    /// <https://github.com/nodejs/node/blob/main/test/parallel/test-path-join.js>
    #[test]
    fn diverges_from_node_path_posix_join() {
        // let arena = Bump::new();

        // path_join: "/foo"
        // assert_eq!(join(&arena, &["", "foo"]), "foo");
        // path_join: "/foo"
        // assert_eq!(join(&arena, &["", "", "foo"]), "foo");
        // path_join: "/../../foo"
        // assert_eq!(join(&arena, &["", "..", "..", "/foo"]), "../../foo");
        // path_join: ""
        // assert_eq!(join(&arena, &["/"]), "/");
        // path_join: ""
        // assert_eq!(join(&arena, &["/", "."]), "/");
        // path_join: "/../../bar"
        // assert_eq!(join(&arena, &["/foo", "../../../bar"]), "/bar");
        // path_join: "/.."
        // assert_eq!(join(&arena, &["/", ".."]), "/");
        // path_join: "/../.."
        // assert_eq!(join(&arena, &["/", "..", ".."]), "/");
        // path_join: ""
        // assert_eq!(join(&arena, &["", "."]), ".");
        // path_join: ""
        // assert_eq!(join(&arena, &[""]), ".");
        // path_join: ""
        // assert_eq!(join(&arena, &["", ""]), ".");
    }

    /// A non-constant (dynamic) segment flushes the working `segments` stack into
    /// `locked_prefix` and freezes everything before it. A later `..` cannot pop
    /// across that boundary, unlike the all-constant case.
    #[test]
    fn dynamic_segment_freezes_preceding_segments() {
        let arena = Bump::new();

        // Baseline: with all-constant segments, `..` pops `x` off `segments`.
        assert_eq!(join(&arena, &["foo", "x", ".."]), "foo");

        // With a dynamic segment between `foo` and `..`, `foo` is flushed into
        // `locked_prefix` and survives — the trailing `..` cannot reach it.
        let args = BumpVec::from_iter_in(
            &arena,
            [
                JsValue::from("foo"),
                JsValue::FreeVar("dynamic".into()),
                JsValue::from(".."),
            ],
        );
        assert_eq!(render(&path_join(&arena, args)), "foo/dynamic/..");
    }

    /// Checks which paths the pattern of `path.join` with dynamic segments
    /// matches. In `segments`, `*` is an unknown value, `pre*post` a template like
    /// `` `pre${x}post` ``, and `a|b` an alternative of `a` and `b` (each of which
    /// can be a template too).
    #[test]
    fn path_join_dynamic_patterns() {
        fn value<'a>(arena: &'a Bump, segment: &str) -> JsValue<'a> {
            let unknown = || JsValue::unknown_empty(false, "dynamic".into());
            match segment {
                "*" => unknown(),
                s if s.contains('|') => JsValue::alternatives(BumpVec::from_iter_in(
                    arena,
                    s.split('|').map(|s| value(arena, s)),
                )),
                s if let Some((pre, post)) = s.split_once('*') => {
                    let mut value = JsValue::concat(BumpVec::from_iter_in(
                        arena,
                        [JsValue::from(pre), unknown(), JsValue::from(post)],
                    ));
                    value.normalize_shallow(arena);
                    value
                }
                s => JsValue::from(s),
            }
        }
        fn matches(segments: &[&str], path: &str) -> bool {
            let arena = Bump::new();
            let args = BumpVec::from_iter_in(&arena, segments.iter().map(|s| value(&arena, s)));
            js_value_to_pattern(&path_join(&arena, args)).is_match(path)
        }

        // A dynamic segment after a static one is joined with a `/`, so siblings
        // that share the prefix are not matched.
        assert!(matches(&["/dir", "*"], "/dir/file.json"));
        assert!(!matches(&["/dir", "*"], "/dir-other/file.json"));
        assert!(!matches(&["/dir", "*", "a"], "/dir-x/a"));
        // An empty dynamic segment is dropped together with its separator, and
        // the prefix may be a file.
        assert!(matches(&["/dir/data.json", "*"], "/dir/data.json"));
        assert!(matches(&["/dir", "*", "a"], "/dir/a"));
        assert!(matches(&["/dir", "*", "*"], "/dir"));
        assert!(matches(&["/dir", "*", "a", "*"], "/dir/x/a"));
        assert!(matches(&["/dir/data.json", "/*|"], "/dir/data.json"));
        // A segment known to be non-empty is never dropped.
        assert!(!matches(&["/dir", "a|b"], "/dir"));
        // A leading `/` of a dynamic segment doesn't double the separator.
        assert!(matches(&["/dir", "/*"], "/dir/x"));
        assert!(matches(&["/dir", "/*|other.json"], "/dir/x"));
        assert!(matches(&["/dir", "/*|other.json"], "/dir/other.json"));
        assert!(matches(&["/dir", "*", "/*"], "/dir/file"));
        assert!(matches(&["/dir", "*", "/*"], "/dir/a/file"));
        assert!(!matches(&["/dir", "*", "/*"], "/dir-other/file"));
        // A `/` after a template part that may be empty may also start the value.
        assert!(matches(&["/dir", "*/x"], "/dir/x"));
        assert!(matches(&["/dir", "*/x"], "/dir/a/x"));
        assert!(!matches(&["/dir", "*/x"], "/dir-a/x"));
        assert!(matches(&["/dir", "//*"], "/dir/x"));
        // `` path.join('/dir', `${cond ? '' : 'a'}/x`) ``
        let arena = Bump::new();
        let part = JsValue::concat(BumpVec::from_iter_in(
            &arena,
            [value(&arena, "|a"), JsValue::from("/x")],
        ));
        let args = BumpVec::from_iter_in(&arena, [JsValue::from("/dir"), part]);
        let pattern = js_value_to_pattern(&path_join(&arena, args));
        assert!(pattern.is_match("/dir/x"));
        assert!(pattern.is_match("/dir/a/x"));
        // `path.join('', x)` is relative, `path.join('/', x)` absolute.
        assert!(matches(&["", "*"], "file.json"));
        assert!(matches(&["/", "*", "file.json"], "/x/file.json"));
        // After a dynamic segment the separator stays optional.
        assert!(matches(&["*", "file.json"], "file.json"));
        assert!(matches(&["*", "file.json"], "dir/file.json"));
    }
}
