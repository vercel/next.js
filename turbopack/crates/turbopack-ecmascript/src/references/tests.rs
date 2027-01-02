use std::path::PathBuf;

use anyhow::Result;
use either::Either;
use itertools::Itertools;
use swc_core::{
    self,
    testing::{NormalizedOutput, fixture},
};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TurboTasks, Vc};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{DiskFileSystem, File, FileContent, FileSystem};
use turbopack_core::{
    asset::AssetContent,
    compile_time_info::CompileTimeInfo,
    environment::{Environment, ExecutionEnvironment, NodeJsEnvironment},
    free_var_references,
    ident::Layer,
    resolve::pattern::Pattern,
    virtual_source::VirtualSource,
};
use turbopack_test_utils::noop_asset_context::NoopAssetContext;

use super::{filter_directory_url_specifiers, is_directory_url_specifier};
use crate::{
    AnalyzeMode, EcmascriptInputTransforms, EcmascriptModuleAsset, EcmascriptOptions,
    EnvVarAccessMode, SpecifiedModuleType,
    code_gen::CodeGen,
    references::{analyze_ecmascript_module, esm::UrlAssetReference},
};

#[fixture("tests/references/**/input.js")]
fn fixture(input: PathBuf) {
    let source = RcStr::from(std::fs::read_to_string(&input).unwrap());
    let input = RcStr::from(input.to_str().unwrap());
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async move {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            fixture_op(
                input.clone(),
                source.clone(),
                AnalyzeMode::code_generation(),
            )
            .read_strongly_consistent()
            .await?;
            fixture_op(input.clone(), source.clone(), AnalyzeMode::tracing())
                .read_strongly_consistent()
                .await?;
            fixture_op(input, source, AnalyzeMode::code_generation_and_tracing())
                .read_strongly_consistent()
                .await?;
            anyhow::Ok(())
        })
        .await
        .unwrap();
    });
}

async fn setup(
    root_dir: &str,
    file: &str,
    source: &str,
    analyze_mode: AnalyzeMode,
) -> Result<ResolvedVc<EcmascriptModuleAsset>> {
    let fs = DiskFileSystem::new(rcstr!("project"), Vc::cell(root_dir.into()));

    let environment = Environment::new(ExecutionEnvironment::NodeJsLambda(
        NodeJsEnvironment::default().resolved_cell(),
    ))
    .to_resolved()
    .await?;
    let compile_time_info = CompileTimeInfo::builder(environment)
        .free_var_references(
            free_var_references!(
                process.env.INLINED1 = "inlined1",
                process.env.INLINED2 = "inlined2",
                process.env.INLINED3 = "inlined3",
                process.env.INLINED4 = "inlined4",
                process.env.INLINED5 = "inlined5",
                process.env.INLINED6 = "inlined6",
            )
            .resolved_cell(),
        )
        .cell()
        .await?
        .to_resolved()
        .await?;
    let layer = Layer::new(rcstr!("test"));
    let module_asset_context = NoopAssetContext {
        compile_time_info,
        layer,
    }
    .resolved_cell();

    let module = EcmascriptModuleAsset::builder(
        ResolvedVc::upcast(
            VirtualSource::new(
                fs.root().await?.join(file)?,
                AssetContent::file(FileContent::Content(File::from(source)).cell()),
            )
            .to_resolved()
            .await?,
        ),
        ResolvedVc::upcast(module_asset_context),
        EcmascriptInputTransforms::empty().to_resolved().await?,
        EcmascriptOptions {
            follow_reexports: true,
            analyze_mode,
            ..Default::default()
        }
        .resolved_cell(),
        compile_time_info,
        None,
    )
    .build()
    .to_resolved()
    .await?;
    Ok(module)
}

#[turbo_tasks::function(operation, root)]
async fn fixture_op(input: RcStr, source: RcStr, analyze_mode: AnalyzeMode) -> anyhow::Result<()> {
    let input = PathBuf::from(input.as_str());
    let mut output = Vec::new();
    // Fixtures can group independent modules using named sections. Keep them isolated so an
    // access in one case cannot mask a missing access in another.
    let mut cases: Vec<_> = source
        .split("\n// CASE: ")
        .skip(1)
        .map(|case| case.split_once('\n').unwrap())
        .collect();
    let grouped = !cases.is_empty();
    if !grouped {
        cases.push((
            input.file_stem().unwrap().to_str().unwrap(),
            source.as_str(),
        ));
    }
    for (name, source) in cases {
        let module = setup(
            input.parent().unwrap().to_str().unwrap(),
            &format!("{name}.js"),
            source,
            analyze_mode,
        )
        .await?;
        let analysis = analyze_ecmascript_module(*module, None).await?;
        let env_var_info = analysis.env_var_info().await?;

        let (runtime_read, runtime_existence): (Vec<_>, Vec<_>) =
            env_var_info.runtime.iter().partition_map(|(name, mode)| {
                if *mode == EnvVarAccessMode::Read {
                    Either::Left(name)
                } else {
                    Either::Right(name)
                }
            });

        let mut value = format!(
            "runtime_all: {}\nruntime: {runtime_read:#?}",
            env_var_info.runtime_all
        );
        if !runtime_existence.is_empty() {
            value.push_str(&format!("\nruntime_existence: {runtime_existence:#?}"));
        }

        output.push(if grouped {
            format!("=== CASE: {name} ===\n{value}\n")
        } else {
            value
        });
    }

    // Environment variable usage must be identical in all analysis modes.
    NormalizedOutput::from(output.join("\n"))
        .compare_to_file(input.with_file_name("env-vars.snapshot"))
        .unwrap();

    Ok(())
}

#[test]
fn root_relative_path_recognizes_paths_in_root_form() {
    use crate::references::root_relative_path;

    assert_eq!(root_relative_path("/ROOT"), Some(""));
    assert_eq!(root_relative_path("/ROOT/"), Some(""));
    assert_eq!(root_relative_path("/ROOT/a/b"), Some("a/b"));
    assert_eq!(root_relative_path("/ROOTa"), None);
    assert_eq!(root_relative_path("/ROOTa/b"), None);
    assert_eq!(root_relative_path("a/b"), None);
    assert_eq!(root_relative_path("./a"), None);
    assert_eq!(root_relative_path("/a/ROOT"), None);
}

#[test]
fn test_is_directory_url_specifier() {
    for dir in [
        ".",
        "..",
        "./",
        "../",
        "/",
        "/.",
        "/..",
        "./.",
        "./..",
        "../.",
        "../..",
        "./subdir/",
        "../subdir/",
        "subdir/",
        "/subdir/",
        "./subdir/.",
        "./subdir/..",
        "subdir/.",
        "subdir/..",
        ".?foo=1",
        "./#bar",
        ".?foo=1#bar",
        "./#bar?baz=1",
        "..?a=1",
        "../#x",
        "./subdir/?q=1",
        "./subdir/.#frag",
        "./subdir/..?q=1#h",
        "/?a=1",
        "./foo:bar/",
        "foo/bar:baz/",
    ] {
        assert!(
            is_directory_url_specifier(dir),
            "expected directory URL specifier: {dir:?}"
        );
    }

    for non_dir in [
        "",
        "?foo=1",
        "#hash",
        "./asset.txt",
        "asset.txt",
        "file.png?default",
        "./asset.txt?dir=/",
        "./asset.txt#/",
        "./asset.txt#.",
        "./asset.txt?a=..",
        "./.hidden",
        "./.env",
        "./sub/.env",
        "./foo..bar",
        "./foo.bar",
        "./foo.",
        "./foo..",
        "./...",
        "...",
        "https://example.com/dir/",
        "https://example.com/.",
        "http://localhost:3000/",
        "data:text/plain,/",
        "data:text/plain,.",
        "file:///foo/bar/",
        "custom+scheme-1.0:foo/",
        "C:/dir/",
        "//example.com/dir/",
        "//",
    ] {
        assert!(
            !is_directory_url_specifier(non_dir),
            "expected non-directory URL specifier: {non_dir:?}"
        );
    }
}

#[test]
fn test_filter_directory_url_specifiers() {
    assert_eq!(
        filter_directory_url_specifiers(Pattern::Constant(rcstr!("."))),
        (None, true)
    );
    assert_eq!(
        filter_directory_url_specifiers(Pattern::Alternatives(vec![
            Pattern::Constant(rcstr!(".")),
            Pattern::Constant(rcstr!("./")),
            Pattern::Constant(rcstr!("./sub/")),
        ])),
        (None, true)
    );

    assert_eq!(
        filter_directory_url_specifiers(Pattern::Alternatives(vec![
            Pattern::Constant(rcstr!(".")),
            Pattern::Constant(rcstr!("./asset.txt")),
        ])),
        (Some(Pattern::Constant(rcstr!("./asset.txt"))), true)
    );
    assert_eq!(
        filter_directory_url_specifiers(Pattern::Alternatives(vec![
            Pattern::Constant(rcstr!("./")),
            Pattern::Constant(rcstr!("./a.txt")),
            Pattern::Constant(rcstr!("./b.txt")),
        ])),
        (
            Some(Pattern::Alternatives(vec![
                Pattern::Constant(rcstr!("./a.txt")),
                Pattern::Constant(rcstr!("./b.txt")),
            ])),
            true
        )
    );

    let non_dir_alts = Pattern::Alternatives(vec![
        Pattern::Constant(rcstr!("./a.txt")),
        Pattern::Constant(rcstr!("./b.txt")),
    ]);
    assert_eq!(
        filter_directory_url_specifiers(non_dir_alts.clone()),
        (Some(non_dir_alts), false)
    );

    for dir_concat in [
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("../")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("/")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("sub/")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./foo:")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
        Pattern::Concatenation(vec![Pattern::Constant(rcstr!(".?a=")), Pattern::Dynamic]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/.")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/..")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/?v=")),
            Pattern::Dynamic,
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./sub/?foo=")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
    ] {
        assert_eq!(
            filter_directory_url_specifiers(dir_concat.clone()),
            (None, true),
            "expected directory concatenation: {dir_concat:?}"
        );
    }

    for non_dir_concat in [
        Pattern::Concatenation(vec![Pattern::Dynamic, Pattern::Constant(rcstr!("/"))]),
        Pattern::Concatenation(vec![
            Pattern::Dynamic,
            Pattern::Constant(rcstr!(":text/plain,/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("http")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("://example.com/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!(".")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("..")),
        ]),
        Pattern::Concatenation(vec![Pattern::Constant(rcstr!("./")), Pattern::Dynamic]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./file.txt?redirect=")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("./sub/")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("?dir=/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("https://example.com/")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
        Pattern::Concatenation(vec![
            Pattern::Constant(rcstr!("//example.com/")),
            Pattern::Dynamic,
            Pattern::Constant(rcstr!("/")),
        ]),
    ] {
        assert_eq!(
            filter_directory_url_specifiers(non_dir_concat.clone()),
            (Some(non_dir_concat), false),
            "expected non-directory concatenation"
        );
    }
}

#[turbo_tasks::function(operation, root)]
async fn assert_virtual_url_module_op(
    source_code: RcStr,
    expect_url_reference: bool,
    expect_url_codegen: bool,
    expect_import_meta_binding: bool,
) -> Result<()> {
    let fs = turbo_tasks_fs::VirtualFileSystem::new();
    let root = fs.root().owned().await?;
    let source = ResolvedVc::upcast(
        VirtualSource::new(
            root.join("mod.mjs")?,
            AssetContent::file(FileContent::Content(File::from(source_code.as_str())).cell()),
        )
        .to_resolved()
        .await?,
    );

    let environment = Environment::new(ExecutionEnvironment::NodeJsLambda(
        NodeJsEnvironment::default().resolved_cell(),
    ))
    .to_resolved()
    .await?;
    let compile_time_info = CompileTimeInfo::builder(environment)
        .cell()
        .await?
        .to_resolved()
        .await?;
    let module_asset_context = NoopAssetContext {
        compile_time_info,
        layer: Layer::new(rcstr!("test")),
    }
    .resolved_cell();

    let module = EcmascriptModuleAsset::builder(
        source,
        ResolvedVc::upcast(module_asset_context),
        EcmascriptInputTransforms::empty().to_resolved().await?,
        EcmascriptOptions {
            specified_module_type: SpecifiedModuleType::EcmaScript,
            analyze_mode: AnalyzeMode::code_generation_and_tracing(),
            ..Default::default()
        }
        .resolved_cell(),
        compile_time_info,
        None,
    )
    .build()
    .to_resolved()
    .await?;

    let analysis = analyze_ecmascript_module(*module, None).await?;
    let has_url_reference = analysis
        .references
        .iter()
        .any(|r| ResolvedVc::try_downcast_type::<UrlAssetReference>(*r).is_some());
    let code_gens = analysis.code_generation.await?;
    let has_url_codegen = code_gens
        .code_gens
        .iter()
        .any(|cg| matches!(cg, CodeGen::UrlAssetReferenceCodeGen(_)));
    let has_import_meta_binding = code_gens
        .code_gens
        .iter()
        .any(|cg| matches!(cg, CodeGen::ImportMetaBinding(_)));

    assert_eq!(
        has_url_reference, expect_url_reference,
        "unexpected UrlAssetReference presence for:\n{source_code}"
    );
    assert_eq!(
        has_url_codegen, expect_url_codegen,
        "unexpected UrlAssetReferenceCodeGen presence for:\n{source_code}"
    );
    assert_eq!(
        has_import_meta_binding, expect_import_meta_binding,
        "unexpected ImportMetaBinding presence for:\n{source_code}"
    );

    Ok(())
}

#[test]
fn test_new_url_directory_analysis_skips_url_reference_and_keeps_import_meta() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async move {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    var _scriptName = import.meta.url;
                    export const dir = new URL(".", _scriptName);
                    "#
                ),
                false,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export const dir = new URL("./sub/?a=1#b", import.meta.url);
                    "#
                ),
                false,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    var _scriptName = import.meta.url;
                    export const asset = new URL("./asset.txt", _scriptName);
                    "#
                ),
                true,
                true,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function pickDir(cond) {
                        return new URL(cond ? "." : "./sub/", import.meta.url);
                    }
                    "#
                ),
                false,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function pickDirAlt(cond) {
                        let target = ".";
                        if (cond) {
                            target = "./sub/";
                        }
                        return new URL(target, import.meta.url);
                    }
                    "#
                ),
                false,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function pickNestedDir(cond, other) {
                        let target = cond ? "." : "./sub/";
                        if (other) {
                            target = "../";
                        }
                        return new URL(target, import.meta.url);
                    }
                    "#
                ),
                false,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function pickTernaryMixed(cond) {
                        return new URL(cond ? "." : "./asset.txt", import.meta.url);
                    }
                    "#
                ),
                true,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function pickTwoFiles(cond) {
                        return new URL(cond ? "./a.txt" : "./b.txt", import.meta.url);
                    }
                    "#
                ),
                true,
                true,
                true,
            )
            .read_strongly_consistent()
            .await?;

            for expr in [
                "new URL(`${base}/`, import.meta.url)",
                "new URL(`${scheme}:text/plain,/`, import.meta.url)",
                "new URL(`http${s}://example.com/`, import.meta.url)",
            ] {
                assert_virtual_url_module_op(
                    format!("export function f(base, scheme, s) {{ return {expr}; }}").into(),
                    true,
                    true,
                    true,
                )
                .read_strongly_consistent()
                .await?;
            }

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function pick(cond) {
                        let target = ".";
                        if (cond) {
                            target = "./asset.txt";
                        }
                        return new URL(target, import.meta.url);
                    }
                    "#
                ),
                true,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function startWorker() {
                        const url = new URL("./worker.ts", import.meta.url);
                        return new Worker(url);
                    }
                    "#
                ),
                false,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function startMixedWorker(cond) {
                        const url = new URL(cond ? "./dir/" : "./worker.ts", import.meta.url);
                        return new Worker(url);
                    }
                    "#
                ),
                true,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function startDirWorker() {
                        const url = new URL("./", import.meta.url);
                        return new Worker(url);
                    }
                    "#
                ),
                false,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            assert_virtual_url_module_op(
                rcstr!(
                    r#"
                    export function startInlineDirWorker() {
                        return new Worker(new URL("./", import.meta.url));
                    }
                    "#
                ),
                false,
                false,
                true,
            )
            .read_strongly_consistent()
            .await?;

            anyhow::Ok(())
        })
        .await
        .unwrap();
    });
}
