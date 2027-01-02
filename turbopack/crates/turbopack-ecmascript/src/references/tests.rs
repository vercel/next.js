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
    virtual_source::VirtualSource,
};
use turbopack_test_utils::noop_asset_context::NoopAssetContext;

use crate::{
    AnalyzeMode, EcmascriptInputTransforms, EcmascriptModuleAsset, EcmascriptOptions,
    EnvVarAccessMode, references::analyze_ecmascript_module,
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
fn resolve_file_url_resolves_path_relative_urls() {
    use crate::references::resolve_file_url;

    let base = "/ROOT/pkg/node/index.js";
    assert_eq!(
        resolve_file_url(base, "./glue.cjs").as_deref(),
        Some("/ROOT/pkg/node/glue.cjs")
    );
    assert_eq!(
        resolve_file_url(base, "../wasm/my_wasm.js").as_deref(),
        Some("/ROOT/pkg/wasm/my_wasm.js")
    );
    assert_eq!(
        resolve_file_url(base, "glue.cjs").as_deref(),
        Some("/ROOT/pkg/node/glue.cjs")
    );
    // The directory of the module, e.g. to `path.join()` it.
    assert_eq!(
        resolve_file_url(base, ".").as_deref(),
        Some("/ROOT/pkg/node/")
    );
    assert_eq!(
        resolve_file_url(base, "./a%20b.cjs").as_deref(),
        Some("/ROOT/pkg/node/a b.cjs")
    );
    // `%` in the module path is not an escape sequence.
    assert_eq!(
        resolve_file_url("/ROOT/a%41/index.js", "./glue.cjs").as_deref(),
        Some("/ROOT/a%41/glue.cjs")
    );

    for url in [
        // Absolute, scheme-relative and root-relative URLs don't depend on the module.
        "file:///ROOT/pkg/glue.cjs",
        "data:text/javascript,0",
        "//host/glue.cjs",
        "/ROOT/pkg/glue.cjs",
        "\\ROOT\\pkg\\glue.cjs",
        " /ROOT/pkg/glue.cjs",
        "\t/ROOT/pkg/glue.cjs",
        // Not a plain file path.
        "./glue.cjs?query",
        "./glue.cjs#hash",
        "./a%2fb.cjs",
        "./a%5Cb.cjs",
        "./a%00.cjs",
        // Would be parsed as a query or fragment of the request.
        "./a%3Fb.cjs",
        "./a%23b.cjs",
        // Leaves the root.
        "../../../outside.cjs",
    ] {
        assert_eq!(resolve_file_url(base, url), None, "{url}");
    }
}
