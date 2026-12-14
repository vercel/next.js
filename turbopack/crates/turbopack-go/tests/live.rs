#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

use std::{
    collections::BTreeMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result, ensure};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ReadRef, ResolvedVc, TurboTasks, Vc};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{
    DiskFileSystem, DiskFileSystemMap, DiskWatcherConfig, FileContent, FileSystemPath,
};
use turbopack_go::{
    GoBuildContext, GoBuildOptions, GoBuildOutcome, GoBuildSession, GoBundleResult, GoDeclarations,
    GoExports, GoSessionPool, GoSourcePosition, GoSourceSelection, GoSourceSet, GoTarget,
    GoToolchainOptions, GoValue, filesystem, filesystem_with_poll_interval, go_bundle_from_sources,
    go_bundle_with_generated_files, go_declarations, go_exports, go_package_bundle_from_sources,
    go_packages_bundle_from_sources, go_source_failure, go_source_set, read_with_validated_builds,
    read_with_validated_inputs,
};

fn copy_tree(source: &Path, target: &Path) -> Result<()> {
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target.join(entry.file_name()))?;
        } else {
            std::fs::copy(entry.path(), target.join(entry.file_name()))?;
        }
    }
    Ok(())
}

struct Session {
    temp: tempfile::TempDir,
    project: PathBuf,
    tt: Arc<TurboTasks<TurboTasksBackend>>,
    fs: ResolvedVc<DiskFileSystem>,
    go_context: GoBuildContext,
}
impl Session {
    async fn new() -> Result<Self> {
        let temp = tempfile::tempdir()?;
        let project = temp.path().join("project");
        copy_tree(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixture"),
            &project,
        )?;
        let project = std::fs::canonicalize(project)?;
        // The documented fixture is also used for manual edits. Give each test its own
        // deterministic initial asset without modifying that working example.
        std::fs::write(project.join("cmd/files/assets/message.txt"), "embedded-v1")?;
        let tool = std::env::var("TURBOPACK_GO").unwrap_or_else(|_| "go".into());
        let go_context = GoBuildContext::host(Path::new(&tool), None, "").await?;
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                storage_mode: None,
                small_preallocation: true,
                ..Default::default()
            },
            noop_backing_storage(),
        ));
        let path: RcStr = project.to_string_lossy().into_owned().into();
        let fs = tt
            .run_once(async move { filesystem(path).resolve().strongly_consistent().await })
            .await?;
        Ok(Self {
            temp,
            project,
            tt,
            fs,
            go_context,
        })
    }
    async fn fetch(&self, files: &[&str]) -> Result<Vec<u8>> {
        self.fetch_generated(files, BTreeMap::new()).await
    }
    async fn fetch_generated(
        &self,
        files: &[&str],
        generated: BTreeMap<RcStr, RcStr>,
    ) -> Result<Vec<u8>> {
        let files = files.iter().map(|file| RcStr::from(*file)).collect();
        let fs = self.fs;
        let go_context = self.go_context.clone();
        self.tt
            .run_once(async move {
                let operation = go_bundle_with_generated_files(
                    FileSystemPath {
                        fs: ResolvedVc::upcast(fs),
                        path: rcstr!(""),
                    },
                    files,
                    go_context,
                    generated,
                );
                let result = read_with_validated_inputs(
                    || operation.read_strongly_consistent(),
                    |value| Some(&**value),
                )
                .await?;
                let file = match &result.outcome {
                    GoBuildOutcome::Success(file) => *file,
                    GoBuildOutcome::Failed(message) => anyhow::bail!("{message}"),
                    GoBuildOutcome::Retry => {
                        anyhow::bail!("Go inputs changed during the build; retry")
                    }
                    GoBuildOutcome::Cancelled => anyhow::bail!("Go build cancelled"),
                }
                .await?;
                let FileContent::Content(file) = &*file else {
                    anyhow::bail!("missing executable")
                };
                let mut bytes = Vec::new();
                file.read().read_to_end(&mut bytes)?;
                Ok(bytes)
            })
            .await
    }
    async fn invalidate(&self) -> Result<()> {
        let fs = self.fs;
        self.tt
            .run_once(async move {
                fs.await?.invalidate();
                Ok(())
            })
            .await
    }
    async fn write(&self, path: &str, text: &str) -> Result<()> {
        let target = self.project.join(path);
        std::fs::create_dir_all(target.parent().unwrap())?;
        std::fs::write(target, text)?;
        self.invalidate().await
    }
    async fn replace(&self, path: &str, before: &str, after: &str) -> Result<()> {
        let text = std::fs::read_to_string(self.project.join(path))?;
        assert!(text.contains(before));
        self.write(path, &text.replace(before, after)).await
    }
    fn counts(&self) -> (usize, usize) {
        self.go_context.invocation_counts()
    }
    async fn run(&self, files: &[&str]) -> Result<String> {
        self.run_bytes(self.fetch(files).await?).await
    }
    async fn run_bytes(&self, bytes: Vec<u8>) -> Result<String> {
        let path = self
            .temp
            .path()
            .join(format!("program{}", std::env::consts::EXE_SUFFIX));
        let mut temp = tempfile::NamedTempFile::new_in(self.temp.path())?;
        temp.write_all(&bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            temp.as_file()
                .set_permissions(std::fs::Permissions::from_mode(0o755))?;
        }
        // Close the writable handle before publishing the executable.
        temp.into_temp_path()
            .persist(&path)
            .map_err(|error| error.error)?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let output = loop {
            match tokio::process::Command::new(&path).output().await {
                Ok(output) => break output,
                // A concurrently forked compiler can briefly inherit a writable handle
                // until exec closes it, even after this process has closed its own handle.
                Err(error)
                    if error.kind() == std::io::ErrorKind::ExecutableFileBusy
                        && std::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                Err(error) => return Err(error.into()),
            }
        };
        ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(String::from_utf8(output.stdout)?)
    }
    async fn body(&self, expected: &str) -> Result<()> {
        let json: serde_json::Value = serde_json::from_str(&self.run(FILES).await?)?;
        assert_eq!(json["body"], expected);
        Ok(())
    }
    async fn eventually_run(&self, files: &[&str], expected: &str) -> Result<()> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            let observed = self.run(files).await;
            if observed
                .as_ref()
                .is_ok_and(|output| output.trim() == expected)
            {
                return Ok(());
            }
            ensure!(
                std::time::Instant::now() < deadline,
                "timed out waiting for {expected}: {observed:?}"
            );
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }
    async fn stop(self) {
        self.tt.stop_and_wait().await;
    }
}
const FILES: &[&str] = &["cmd/files/main.go", "cmd/files/helper.go"];

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn explicit_files_memoization_dependencies_and_recovery() -> Result<()> {
    let session = Session::new().await?;
    let reordered = [FILES[1], FILES[0], FILES[0]];
    let (a, b) = tokio::join!(session.fetch(FILES), session.fetch(&reordered));
    assert_eq!(a?, b?);
    session.body("explicit-v1:helper-v1:embedded-v1").await?;
    assert_eq!(session.counts(), (2, 1));
    assert_eq!(session.go_context.module_configuration_invocations(), 1);
    session
        .replace(
            "cmd/files/unused.go",
            "unlisted sibling must not run",
            "still excluded",
        )
        .await?;
    session.body("explicit-v1:helper-v1:embedded-v1").await?;
    // write() explicitly invalidates the entire filesystem, including discovery.
    // Go's resulting inputs still exclude this sibling, so compilation is reused.
    assert_eq!(session.counts().1, 1, "unlisted contents must not rebuild");
    let before = session.counts();
    session
        .replace("cmd/files/helper.go", "explicit-v1", "explicit-v2")
        .await?;
    session.body("explicit-v2:helper-v1:embedded-v1").await?;
    assert!(
        session.counts().0 >= before.0 + 2,
        "Go must rediscover source edits"
    );
    assert_eq!(session.counts().1, before.1 + 1);
    let before = session.counts();
    session
        .replace("internal/message/message.go", "helper-v1", "helper-v2")
        .await?;
    session.body("explicit-v2:helper-v2:embedded-v1").await?;
    assert!(
        session.counts().0 >= before.0 + 2,
        "Go must rediscover imported source edits"
    );
    assert_eq!(session.counts().1, before.1 + 1);
    let before = session.counts();
    session
        .write("cmd/files/assets/message.txt", "embedded-v2")
        .await?;
    session.body("explicit-v2:helper-v2:embedded-v2").await?;
    assert!(session.counts().0 >= before.0 + 2);
    assert_eq!(session.counts().1, before.1 + 1);
    assert_eq!(
        session.go_context.module_configuration_invocations(),
        1,
        "source and asset edits must reuse Go's module configuration"
    );
    session
        .write(
            "internal/helper/added.go",
            "package helper\nfunc init() { panic(\"included dependency sibling\") }\n",
        )
        .await?;
    assert!(
        session
            .run(FILES)
            .await
            .unwrap_err()
            .to_string()
            .contains("included dependency sibling")
    );
    std::fs::remove_file(session.project.join("internal/helper/added.go"))?;
    session.invalidate().await?;
    session.body("explicit-v2:helper-v2:embedded-v2").await?;
    session
        .write(
            "cmd/files/helper.go",
            "package main\nfunc value() string { invalid Go }\n",
        )
        .await?;
    assert!(
        session
            .fetch(FILES)
            .await
            .unwrap_err()
            .to_string()
            .contains("syntax error")
    );
    let failed = session.counts();
    assert!(session.fetch(FILES).await.is_err());
    assert_eq!(
        session.counts(),
        failed,
        "unchanged errors must be memoized"
    );
    session
        .write(
            "cmd/files/helper.go",
            "package main\nfunc value() string { return \"repaired\" }\n",
        )
        .await?;
    session.body("repaired:helper-v2:embedded-v2").await?;
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missing_inputs_imports_and_embed_matches() -> Result<()> {
    let session = Session::new().await?;
    let files = [FILES[0], "cmd/files/missing.go"];
    assert!(session.fetch(&files).await.is_err());
    session
        .write(
            "cmd/files/missing.go",
            "package main\nfunc value() string { return \"created\" }\n",
        )
        .await?;
    assert!(
        session
            .run(&files)
            .await?
            .contains("created:helper-v1:embedded-v1")
    );
    session
        .write(
            "internal/helper/helper.go",
            "package helper\nimport \"example.com/native-fixture/internal/missing\"\nfunc \
             Message() string { return missing.Text() }\n",
        )
        .await?;
    assert!(
        session
            .fetch(FILES)
            .await
            .unwrap_err()
            .to_string()
            .contains("missing")
    );
    session
        .write(
            "internal/missing/missing.go",
            "package missing\nfunc Text() string { return \"created-import\" }\n",
        )
        .await?;
    session
        .body("explicit-v1:created-import:embedded-v1")
        .await?;
    session
        .replace(
            "cmd/files/main.go",
            "var assets embed.FS",
            "var assets embed.FS",
        )
        .await?;
    session
        .write(
            "embed.go",
            "package main\nimport (\"embed\"; \"fmt\")\n//go:embed all:cmd/files/assets/*\nvar \
             files embed.FS\nfunc main() { names, _ := files.ReadDir(\"cmd/files/assets\"); \
             fmt.Println(len(names)) }\n",
        )
        .await?;
    assert_eq!(session.run(&["embed.go"]).await?.trim(), "1");
    session
        .write("cmd/files/assets/.hidden", "included")
        .await?;
    assert_eq!(session.run(&["embed.go"]).await?.trim(), "2");
    std::fs::remove_file(session.project.join("cmd/files/assets/.hidden"))?;
    session.invalidate().await?;
    assert_eq!(session.run(&["embed.go"]).await?.trim(), "1");
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn module_root_package_creation_and_replacement_invalidate_discovery() -> Result<()> {
    let session = Session::new().await?;
    let files = ["cmd/app/main.go"];
    session
        .write(
            files[0],
            "package main\nimport (\"fmt\"; root \"example.com/native-fixture\")\nfunc main() { \
             fmt.Println(root.Text()) }\n",
        )
        .await?;
    let fs = session.fs;
    session
        .tt
        .run_once(async move {
            fs.await?.start_watching().await?;
            Ok(())
        })
        .await?;

    let result = async {
        let error = session.fetch(&files).await.unwrap_err().to_string();
        assert!(error.contains("example.com/native-fixture"), "{error}");
        let failed = session.counts();
        assert!(session.fetch(&files).await.is_err());
        assert_eq!(session.counts(), failed, "the initial failure is memoized");

        // Do not use Session::write here: only watcher events may invalidate discovery.
        let source = session.project.join("root.go");
        std::fs::write(
            &source,
            "package root\nfunc Text() string { return \"created-root-package\" }\n",
        )?;
        wait_for_output(&session, &files, "created-root-package").await?;

        // Losing the last source file must keep observing the root directory, even though
        // go list stops reporting both the package's Dir and its old source filename.
        std::fs::remove_file(source)?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            if let Err(error) = session.fetch(&files).await
                && error.to_string().contains("example.com/native-fixture")
            {
                break;
            }
            ensure!(
                std::time::Instant::now() < deadline,
                "removing the module-root package did not invalidate discovery"
            );
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        std::fs::write(
            session.project.join("replacement.go"),
            "package root\nfunc Text() string { return \"replaced-root-package\" }\n",
        )?;
        wait_for_output(&session, &files, "replaced-root-package").await
    }
    .await;

    session
        .tt
        .run_once(async move {
            fs.await?.stop_watching().await;
            Ok(())
        })
        .await?;
    session.stop().await;
    result
}

async fn wait_for_output(session: &Session, files: &[&str], expected: &str) -> Result<()> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let observed = session.run(files).await;
        if observed
            .as_ref()
            .is_ok_and(|output| output.trim() == expected)
        {
            return Ok(());
        }
        ensure!(
            std::time::Instant::now() < deadline,
            "watcher did not rebuild {expected}: {observed:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn standalone_and_unsupported_configuration() -> Result<()> {
    let mut session = Session::new().await?;
    let original_cache = session.go_context.cache.clone();
    let original_module_cache = session.go_context.module_cache.clone();
    let modules = session.temp.path().join("modules");
    std::fs::create_dir(&modules)?;
    session.go_context.module_cache = std::fs::canonicalize(modules)?
        .to_string_lossy()
        .into_owned()
        .into();
    for cache in [
        session.project.join("cmd/files/assets/cache"),
        session.project.clone(),
        session.temp.path().to_owned(),
        Path::new(session.go_context.module_cache.as_str()).join("build-cache"),
    ] {
        std::fs::create_dir_all(&cache)?;
        session.go_context.cache = std::fs::canonicalize(&cache)?
            .to_string_lossy()
            .into_owned()
            .into();
        let error = tokio::time::timeout(std::time::Duration::from_secs(15), session.fetch(FILES))
            .await?
            .err()
            .ok_or_else(|| anyhow::anyhow!("overlapping build cache unexpectedly succeeded"))?
            .to_string();
        assert!(error.contains("Go build cache must be outside"), "{error}");
        assert_eq!(
            session.counts(),
            (0, 0),
            "reject before invoking discovery or compilation"
        );
    }
    session.go_context.cache = original_cache;
    session.go_context.module_cache = original_module_cache;
    std::fs::remove_file(session.project.join("go.mod"))?;
    session
        .write(
            "main.go",
            "package main\nimport \"fmt\"\nfunc main() { fmt.Println(\"standalone\") }\n",
        )
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "standalone");
    assert_eq!(session.counts(), (1, 1));
    assert_eq!(session.go_context.module_configuration_invocations(), 0);
    assert_eq!(session.run(&["main.go"]).await?.trim(), "standalone");
    assert_eq!(session.counts(), (1, 1), "unchanged inputs must do no work");
    let before = session.counts();
    session.replace("main.go", "standalone", "edited").await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "edited");
    assert_eq!(
        session.counts().1,
        before.1 + 1,
        "Go rediscovers edited source files"
    );
    assert!(session.counts().0 > before.0);
    let before = session.counts();
    session
        .write("go.mod", "module example.com/native-fixture\ngo 1.24\n")
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "edited");
    assert_eq!(session.counts().1, before.1 + 1);
    assert!(session.counts().0 > before.0);
    assert_eq!(session.go_context.module_configuration_invocations(), 1);
    let before = session.counts();
    session.replace("main.go", "edited", "module-edit").await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "module-edit");
    assert_eq!(session.counts().1, before.1 + 1);
    assert!(session.counts().0 > before.0);
    let unchanged = session.counts();
    assert_eq!(session.run(&["main.go"]).await?.trim(), "module-edit");
    assert_eq!(session.counts(), unchanged);
    assert_eq!(session.go_context.module_configuration_invocations(), 1);
    session
        .write("go.mod", "module example.com/renamed\ngo 1.24\n")
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "module-edit");
    assert_eq!(session.go_context.module_configuration_invocations(), 2);
    session
        .write(
            "go.mod",
            "module example.com/native-fixture\ngo 1.24\nrequire example.com/outside \
             v0.0.0\nreplace example.com/outside => ../outside\n",
        )
        .await?;
    assert!(
        session
            .fetch(&["main.go"])
            .await
            .unwrap_err()
            .to_string()
            .contains("replacements")
    );
    session
        .write("go.mod", "module example.com/native-fixture\ngo 1.24\n")
        .await?;
    session.write("go.work", "go 1.24\nuse .\n").await?;
    assert!(
        session
            .fetch(&["main.go"])
            .await
            .unwrap_err()
            .to_string()
            .contains("workspaces")
    );
    std::fs::remove_file(session.project.join("go.work"))?;
    session.invalidate().await?;
    assert!(
        session
            .fetch(&["main.go", FILES[1]])
            .await
            .unwrap_err()
            .to_string()
            .contains("share one directory")
    );
    session
        .write("cancelled.go", "package main\nfunc main() {}\n")
        .await?;
    session.go_context.cancel();
    assert_eq!(
        session
            .fetch(&["cancelled.go"])
            .await
            .err()
            .unwrap()
            .to_string(),
        "Go build cancelled"
    );
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn directory_replacements_inside_the_module_are_tracked_sources() -> Result<()> {
    let session = Session::new().await?;
    // Frameworks map an SDK shipped in node_modules with an ordinary directory replacement,
    // which editors and linters resolve too. No module download or go.sum entry is needed.
    session
        .write("node_modules/sdk/go.mod", "module nextjs.org/go\ngo 1.24\n")
        .await?;
    session
        .write(
            "node_modules/sdk/sdk.go",
            "package next\nconst Message = \"sdk-v1\"\n",
        )
        .await?;
    let module = "module example.com/native-fixture\ngo 1.24\nrequire nextjs.org/go v0.0.0\n";
    session
        .write(
            "go.mod",
            &format!("{module}replace nextjs.org/go => ./node_modules/sdk\n"),
        )
        .await?;
    session
        .write(
            "main.go",
            "package main\nimport (\n\t\"fmt\"\n\tnext \"nextjs.org/go\"\n)\nfunc main() { \
             fmt.Println(next.Message) }\n",
        )
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "sdk-v1");
    session
        .replace("node_modules/sdk/sdk.go", "sdk-v1", "sdk-v2")
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "sdk-v2");
    // A missing package in the replaced module is observed, so creating it recovers even
    // when no other package of that module is imported.
    session
        .write(
            "main.go",
            "package main\nimport (\n\t\"fmt\"\n\t\"nextjs.org/go/extra\"\n)\nfunc main() { \
             fmt.Println(extra.Value) }\n",
        )
        .await?;
    let error = session.fetch(&["main.go"]).await.unwrap_err().to_string();
    assert!(error.contains("nextjs.org/go/extra"), "{error}");
    // Write without invalidating the filesystem: only the tracked inputs reveal the change.
    std::fs::create_dir_all(session.project.join("node_modules/sdk/extra"))?;
    std::fs::write(
        session.project.join("node_modules/sdk/extra/extra.go"),
        "package extra\nconst Value = \"extra\"\n",
    )?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "extra");
    for (replacement, message) in [
        ("example.com/sdk v1.0.0", "versioned Go module replacements"),
        ("../outside", "inside the project root"),
    ] {
        session
            .write(
                "go.mod",
                &format!("{module}replace nextjs.org/go => {replacement}\n"),
            )
            .await?;
        let error = session.fetch(&["main.go"]).await.unwrap_err().to_string();
        assert!(error.contains(message), "{error}");
    }
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn directory_replacements_outside_the_module_resolve_within_the_boundary() -> Result<()> {
    let session = Session::new().await?;
    // In a monorepo the application has its own module, while the package manager installs
    // the SDK at the workspace root, which is the source boundary.
    session
        .write("node_modules/sdk/go.mod", "module nextjs.org/go\ngo 1.24\n")
        .await?;
    session
        .write(
            "node_modules/sdk/sdk.go",
            "package next\nconst Message = \"sdk-v1\"\n",
        )
        .await?;
    let module = "module example.com/web\ngo 1.24\nrequire nextjs.org/go v0.0.0\n";
    session
        .write(
            "apps/web/go.mod",
            &format!("{module}replace nextjs.org/go => ../../node_modules/sdk\n"),
        )
        .await?;
    let directory = "apps/web/app/api";
    session
        .write(
            &format!("{directory}/main.go"),
            "package main\nimport (\n\t\"fmt\"\n\tnext \"nextjs.org/go\"\n)\nfunc main() { \
             fmt.Println(next.Message) }\n",
        )
        .await?;
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let build = || {
        let root = root.clone();
        let options = options.clone();
        let tt = session.tt.clone();
        async move {
            tt.run_once(async move {
                let result = read_with_validated_inputs(
                    || {
                        let root = root.clone();
                        let options = options.clone();
                        async move {
                            let sources = selected_sources(
                                root.clone(),
                                root.join(directory)?,
                                GoSourceSelection::Directory,
                                options.clone(),
                            )
                            .resolve()
                            .strongly_consistent()
                            .await?;
                            selected_bundle(sources, options, BTreeMap::new())
                                .read_strongly_consistent()
                                .await
                        }
                    },
                    |value| Some(&**value),
                )
                .await?;
                let file = match &result.outcome {
                    GoBuildOutcome::Success(file) => *file,
                    GoBuildOutcome::Failed(message) => anyhow::bail!("{message}"),
                    outcome => anyhow::bail!("unexpected result: {outcome:?}"),
                }
                .await?;
                let FileContent::Content(file) = &*file else {
                    anyhow::bail!("missing executable");
                };
                let mut bytes = vec![];
                file.read().read_to_end(&mut bytes)?;
                anyhow::Ok(bytes)
            })
            .await
        }
    };
    assert_eq!(session.run_bytes(build().await?).await?.trim(), "sdk-v1");
    // The replaced sources outside the module are tracked inputs.
    session
        .replace("node_modules/sdk/sdk.go", "sdk-v1", "sdk-v2")
        .await?;
    assert_eq!(session.run_bytes(build().await?).await?.trim(), "sdk-v2");
    // The workspace itself can also be a module required by the application.
    // Its sources are still inside the boundary, even though the replacement
    // directory is an ancestor of the main module rather than a sibling.
    session
        .write("go.mod", "module example.com/workspace\ngo 1.24\n")
        .await?;
    session
        .write(
            "library/value.go",
            "package library\nconst Message = \"parent-v1\"\n",
        )
        .await?;
    session
        .write(
            "apps/web/go.mod",
            &format!(
                "{module}require example.com/workspace v0.0.0\nreplace nextjs.org/go => \
                 ../../node_modules/sdk\nreplace example.com/workspace => ../..\n"
            ),
        )
        .await?;
    session
        .write(
            &format!("{directory}/main.go"),
            "package main\nimport (\n\t\"fmt\"\n\t\"example.com/workspace/library\"\n\tnext \
             \"nextjs.org/go\"\n)\nfunc main() { fmt.Println(next.Message, library.Message) }\n",
        )
        .await?;
    assert_eq!(
        session.run_bytes(build().await?).await?.trim(),
        "sdk-v2 parent-v1"
    );
    session
        .replace("library/value.go", "parent-v1", "parent-v2")
        .await?;
    assert_eq!(
        session.run_bytes(build().await?).await?.trim(),
        "sdk-v2 parent-v2"
    );
    // The boundary still applies: a replacement leaving the project root is rejected.
    session
        .write(
            "apps/web/go.mod",
            &format!("{module}replace nextjs.org/go => ../../../outside\n"),
        )
        .await?;
    let error = build().await.unwrap_err().to_string();
    assert!(error.contains("inside the project root"), "{error}");
    session.stop().await;
    Ok(())
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn assembly_dependencies_track_sources_headers_and_recover_from_errors() -> Result<()> {
    let session = Session::new().await?;
    session
        .write(
            "main.go",
            "package main\nimport (\"fmt\"; \
             \"example.com/native-fixture/internal/assembly\")\nfunc main() { \
             fmt.Println(assembly.Value()) }\n",
        )
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "42");
    let first = session.counts();
    assert_eq!(session.run(&["main.go"]).await?.trim(), "42");
    assert_eq!(
        session.counts(),
        first,
        "unchanged assembly must be memoized"
    );

    // This nested .inc file is absent from go list's HFiles. Its contents must still
    // participate in the build plan, rather than depending only on directory inventories.
    session
        .replace("internal/assembly/values/constants.inc", "41", "51")
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "52");
    assert_eq!(session.counts().1, first.1 + 1);

    let assembly = format!("internal/assembly/value_{}.s", session.go_context.goarch);
    session
        .replace(&assembly, "ASSEMBLY_EXTRA 1", "ASSEMBLY_EXTRA 2")
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "53");
    assert_eq!(session.counts().1, first.1 + 2);

    session
        .replace("internal/assembly/values/constants.inc", "51", "invalid")
        .await?;
    let failure = session.fetch(&["main.go"]).await.unwrap_err().to_string();
    assert!(failure.contains("assembly"), "{failure}");
    session
        .replace("internal/assembly/values/constants.inc", "invalid", "61")
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "63");

    // A missing nested include must retain dependencies that observe its later creation.
    std::fs::remove_file(
        session
            .project
            .join("internal/assembly/values/constants.inc"),
    )?;
    session.invalidate().await?;
    assert!(session.fetch(&["main.go"]).await.is_err());
    session
        .write(
            "internal/assembly/values/constants.inc",
            "#define ASSEMBLY_VALUE 71\n",
        )
        .await?;
    assert_eq!(session.run(&["main.go"]).await?.trim(), "73");
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn imported_build_tags_are_applied_consistently() -> Result<()> {
    let mut session = Session::new().await?;
    session
        .write(
            "internal/message/message.go",
            "//go:build !special\n\npackage message\nfunc Text() string { return \"default\" }\n",
        )
        .await?;
    // Inspect the actual fixture's function name; imported Go package selection includes tags.
    session
        .write(
            "internal/message/special.go",
            "//go:build special\n\npackage message\nfunc Text() string { return \"special\" }\n",
        )
        .await?;
    session
        .write(
            "internal/helper/helper.go",
            "package helper\nimport \"example.com/native-fixture/internal/message\"\nfunc \
             Message() string { return message.Text() }\n",
        )
        .await?;
    session.body("explicit-v1:default:embedded-v1").await?;
    session.go_context.tags = rcstr!("special");
    session.body("explicit-v1:special:embedded-v1").await?;
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn versioned_dependencies_use_the_module_cache_without_downloads() -> Result<()> {
    let mut session = Session::new().await?;
    session
        .write(
            "go.mod",
            "module example.com/native-fixture\ngo 1.24\nrequire example.com/library v1.0.0\n",
        )
        .await?;
    session
        .write(
            "main.go",
            "package main\nimport (\"fmt\"; \"example.com/library\")\nfunc main() { \
             fmt.Println(library.Text()) }\n",
        )
        .await?;
    let cache = session.temp.path().join("modules");
    std::fs::create_dir_all(&cache)?;
    session.go_context.module_cache = std::fs::canonicalize(&cache)?
        .to_string_lossy()
        .into_owned()
        .into();
    session
        .write("go.sum", include_str!("dependency-proxy/go.sum"))
        .await?;
    let original_mod = std::fs::read(session.project.join("go.mod"))?;
    let original_sum = std::fs::read(session.project.join("go.sum"))?;
    let sum = std::fs::metadata(session.project.join("go.sum"))?.modified()?;
    // Exercise actual automatic invalidation even where the host does not deliver native events.
    session.go_context.poll_interval_ms = Some(20);
    let cache_path = session.go_context.module_cache.clone();
    let poll_interval_ms = session.go_context.poll_interval_ms;
    let cache_fs = session
        .tt
        .run_once(async move {
            let fs = filesystem_with_poll_interval(cache_path, poll_interval_ms)
                .resolve()
                .strongly_consistent()
                .await?;
            fs.await?.start_watching().await?;
            Ok(fs)
        })
        .await?;
    assert!(
        session.fetch(&["main.go"]).await.is_err(),
        "downloads must be disabled"
    );
    assert_eq!(std::fs::read(session.project.join("go.mod"))?, original_mod);
    assert_eq!(std::fs::read(session.project.join("go.sum"))?, original_sum);
    let proxy = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/dependency-proxy");
    let proxy = proxy.to_string_lossy().replace('\\', "/");
    let proxy = if cfg!(windows) {
        format!("file:///{proxy}")
    } else {
        format!("file://{proxy}")
    };
    let output = tokio::process::Command::new(session.go_context.go.as_str())
        .current_dir(&session.project)
        .env("GOENV", "off")
        .env("GOTOOLCHAIN", "local")
        .env("GOWORK", "off")
        .env("GOPROXY", proxy)
        .env("GOSUMDB", "off")
        .env("GOMODCACHE", &cache)
        .env("GOFLAGS", "-modcacherw")
        .args(["mod", "download", "example.com/library"])
        .output()
        .await?;
    ensure!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        std::fs::metadata(session.project.join("go.sum"))?.modified()?,
        sum,
        "cache repair must not depend on go.sum being rewritten"
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let error = match session.fetch(&["main.go"]).await {
            Ok(bytes) => {
                assert_eq!(
                    session.run_bytes(bytes).await?.trim(),
                    "versioned-dependency"
                );
                break;
            }
            Err(error) => error,
        };
        ensure!(
            std::time::Instant::now() < deadline,
            "module-cache watcher did not repair discovery (invocations {:?}): {error:#}",
            session.counts(),
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    {
        // Imported module-cache sources use a different Tasks filesystem from the project.
        // Mutating real assembly and a nested header must rebuild through that watcher too.
        // The module cache is immutable to Go's package index. Establish the added assembly
        // fixture with a fresh build cache before asserting edits to existing assembly files.
        let assembly_cache = session.temp.path().join("assembly-build-cache");
        std::fs::create_dir_all(&assembly_cache)?;
        session.go_context.cache = std::fs::canonicalize(assembly_cache)?
            .to_string_lossy()
            .into_owned()
            .into();
        let library = cache.join("example.com/library@v1.0.0");
        let source = library.join("library.go");
        let original = std::fs::read(&source)?;
        // -modcacherw keeps module directories writable; extracted source files can still be
        // read-only. Make this isolated fixture writable while exercising cache edits.
        let original_permissions = std::fs::metadata(&source)?.permissions();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                &source,
                std::fs::Permissions::from_mode(original_permissions.mode() | 0o200),
            )?;
        }
        #[cfg(windows)]
        {
            let mut writable = original_permissions.clone();
            writable.set_readonly(false);
            std::fs::set_permissions(&source, writable)?;
        }
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixture/internal/assembly");
        for name in ["value_amd64.s", "value_arm64.s", "value.h"] {
            let content =
                std::fs::read_to_string(fixture.join(name))?.replace("·Value", "·assemblyValue");
            std::fs::write(library.join(name), content)?;
        }
        copy_tree(&fixture.join("values"), &library.join("values"))?;
        std::fs::write(
            &source,
            "package library\nfunc assemblyValue() uint64\nfunc Text() string { switch \
             assemblyValue() { case 42: return \"external-42\"; case 44: return \"external-44\"; \
             case 54: return \"external-54\"; default: return \"unexpected assembly value\" } }\n",
        )
        .context("editing the isolated module-cache Go source")?;
        session.eventually_run(&["main.go"], "external-42").await?;
        let before = session.counts().1;
        let assembly = library.join(format!("value_{}.s", session.go_context.goarch));
        let content = std::fs::read_to_string(&assembly)?;
        std::fs::write(
            &assembly,
            content.replace("ASSEMBLY_EXTRA 1", "ASSEMBLY_EXTRA 3"),
        )?;
        session.eventually_run(&["main.go"], "external-44").await?;
        assert!(
            session.counts().1 > before,
            "external assembly must rebuild"
        );
        let before = session.counts().1;
        std::fs::write(
            library.join("values/constants.inc"),
            "#define ASSEMBLY_VALUE 51\n",
        )?;
        session.eventually_run(&["main.go"], "external-54").await?;
        assert!(
            session.counts().1 > before,
            "external assembly headers must rebuild"
        );

        std::fs::write(&source, original)?;
        std::fs::set_permissions(source, original_permissions)?;
        // Keep the indexed assembly inventory intact until the temporary cache is removed.
        session
            .eventually_run(&["main.go"], "versioned-dependency")
            .await?;
    }
    session
        .tt
        .run_once(async move {
            cache_fs.await?.stop_watching().await;
            Ok(())
        })
        .await?;
    assert_eq!(
        session.run(&["main.go"]).await?.trim(),
        "versioned-dependency"
    );
    assert_eq!(std::fs::read(session.project.join("go.mod"))?, original_mod);
    assert_eq!(std::fs::read(session.project.join("go.sum"))?, original_sum);
    assert_eq!(
        session.run(&["main.go"]).await?.trim(),
        "versioned-dependency"
    );
    assert_eq!(std::fs::read(session.project.join("go.mod"))?, original_mod);
    assert_eq!(std::fs::read(session.project.join("go.sum"))?, original_sum);
    // A hot cache must not make Go silently populate missing checksums. These cases
    // would succeed and write go.sum if discovery accidentally switched to -mod=mod.
    let partial_sum = include_str!("dependency-proxy/go.sum")
        .lines()
        .filter(|line| line.contains("/go.mod "))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    for checksums in [None, Some(partial_sum.as_bytes())] {
        if let Some(checksums) = checksums {
            std::fs::write(session.project.join("go.sum"), checksums)?;
        } else {
            std::fs::remove_file(session.project.join("go.sum"))?;
        }
        session.invalidate().await?;
        let error = session
            .fetch(&["main.go"])
            .await
            .err()
            .ok_or_else(|| anyhow::anyhow!("build unexpectedly succeeded with missing checksums"))?
            .to_string();
        ensure!(
            error.contains("missing go.sum entry") && error.contains("example.com/library"),
            "{error}"
        );
        assert_eq!(std::fs::read(session.project.join("go.mod"))?, original_mod);
        if let Some(checksums) = checksums {
            assert_eq!(std::fs::read(session.project.join("go.sum"))?, checksums);
        } else {
            assert!(
                !session.project.join("go.sum").exists(),
                "build must not create go.sum"
            );
        }
        // Repair only checksums; keep the same module, source and populated cache.
        session
            .write("go.sum", include_str!("dependency-proxy/go.sum"))
            .await?;
        let first = session.fetch(&["main.go"]).await?;
        assert_eq!(
            session.run_bytes(first).await?.trim(),
            "versioned-dependency"
        );
        assert_eq!(std::fs::read(session.project.join("go.mod"))?, original_mod);
        assert_eq!(std::fs::read(session.project.join("go.sum"))?, original_sum);
    }
    session.stop().await;
    Ok(())
}

#[derive(Clone, Copy, Debug)]
enum RaceChange {
    Body,
    Graph,
    #[cfg(unix)]
    RestoredMtime,
    #[cfg(unix)]
    EditAndRestore,
    #[cfg(unix)]
    Replacement,
    #[cfg(unix)]
    ModuleRestore,
}

struct CancelOnDrop(GoBuildContext);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

fn controlled_go_sidecar(wrapper: &Path, name: &str) -> PathBuf {
    let mut path = wrapper.as_os_str().to_owned();
    path.push(format!(".{name}"));
    path.into()
}

/// Build the same compiler barrier for the single- and multi-package race tests.
async fn controlled_go(host: &GoBuildContext) -> Result<(tempfile::TempDir, PathBuf)> {
    let tools = tempfile::tempdir()?;
    let wrapper = tools
        .path()
        .join(format!("controlled-go{}", std::env::consts::EXE_SUFFIX));
    let compiled = tokio::process::Command::new(host.go.as_str())
        .env("GOENV", "off")
        .env("GOTOOLCHAIN", "local")
        .env("GOWORK", "off")
        .env("CGO_ENABLED", "0")
        .env("GOPROXY", "off")
        .env("GOFLAGS", "")
        .env("GOROOT", host.goroot.as_str())
        .env("GOOS", host.goos.as_str())
        .env("GOARCH", host.goarch.as_str())
        .env("GOCACHE", host.cache.as_str())
        .args(["build", "-o"])
        .arg(&wrapper)
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/controlled-go/main.go"))
        .output()
        .await?;
    ensure!(
        compiled.status.success(),
        "{}",
        String::from_utf8_lossy(&compiled.stderr)
    );
    std::fs::write(controlled_go_sidecar(&wrapper, "go-path"), host.go.as_str())?;
    Ok((tools, wrapper))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn edits_during_discovery_and_compilation_retry_before_publication() -> Result<()> {
    use std::time::{Duration, Instant};
    let tool = std::env::var("TURBOPACK_GO").unwrap_or_else(|_| "go".into());
    let host = GoBuildContext::host(Path::new(&tool), None, "").await?;
    let (_tools, wrapper) = controlled_go(&host).await?;
    let changes = [
        RaceChange::Body,
        RaceChange::Graph,
        #[cfg(unix)]
        RaceChange::RestoredMtime,
        #[cfg(unix)]
        RaceChange::EditAndRestore,
        #[cfg(unix)]
        RaceChange::Replacement,
        #[cfg(unix)]
        RaceChange::ModuleRestore,
    ];
    for action in ["list", "build"] {
        for change in changes {
            let mut session = Session::new().await?;
            let root = session.temp.path();
            let marker = root.join("ready");
            let resume = root.join("resume");
            std::fs::write(root.join("stall"), "")?;
            std::fs::write(root.join("action"), action)?;
            std::fs::write(
                controlled_go_sidecar(&wrapper, "control-path"),
                root.to_str().unwrap(),
            )?;
            session.go_context.go = wrapper.to_string_lossy().into_owned().into();
            let _cancel_on_drop = CancelOnDrop(session.go_context.clone());
            let session = Arc::new(session);
            let consumer = session.clone();
            let work = tokio::spawn(async move { consumer.fetch(FILES).await });
            let deadline = Instant::now() + Duration::from_secs(60);
            while !marker.exists() {
                if work.is_finished() {
                    let error = work.await?.err().map_or_else(
                        || "command finished without reaching its barrier".to_owned(),
                        |error| error.to_string(),
                    );
                    anyhow::bail!(
                        "controlled Go command ended before its barrier: {action}, {change:?}: \
                         {error}"
                    );
                }
                ensure!(
                    Instant::now() < deadline,
                    "controlled Go command did not run: {action}, {change:?}"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            // No explicit invalidation or active watcher: raw consistency guards must
            // detect edits even before watcher delivery and dependency registration.
            let expected = match change {
                RaceChange::Graph => {
                    let created = session.project.join("internal/created");
                    std::fs::create_dir(&created)?;
                    std::fs::write(
                        created.join("created.go"),
                        "package created\nfunc Text() string { return \"during-command\" }\n",
                    )?;
                    std::fs::write(
                        session.project.join("internal/helper/helper.go"),
                        "package helper\nimport \
                         \"example.com/native-fixture/internal/created\"\nfunc Message() string { \
                         return created.Text() }\n",
                    )?;
                    "during-command"
                }
                RaceChange::Body => {
                    let path = session.project.join("internal/message/message.go");
                    let text = std::fs::read_to_string(&path)?;
                    std::fs::write(path, text.replace("helper-v1", "during-command"))?;
                    "during-command"
                }
                #[cfg(unix)]
                RaceChange::RestoredMtime
                | RaceChange::EditAndRestore
                | RaceChange::Replacement
                | RaceChange::ModuleRestore => {
                    use std::os::unix::fs::MetadataExt;
                    let path =
                        session
                            .project
                            .join(if matches!(change, RaceChange::ModuleRestore) {
                                "go.mod"
                            } else {
                                "internal/message/message.go"
                            });
                    let before = std::fs::metadata(&path)?;
                    let text = std::fs::read_to_string(&path)?;
                    let changed = if matches!(change, RaceChange::ModuleRestore) {
                        text.replace("native-fixture", "native-fixturX")
                    } else {
                        text.replace("helper-v1", "helper-v2")
                    };
                    assert_ne!(text, changed);
                    assert_eq!(text.len(), changed.len());
                    let times =
                        || std::fs::FileTimes::new().set_modified(before.modified().unwrap());
                    match change {
                        RaceChange::Replacement => {
                            let mut replacement =
                                tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
                            replacement.write_all(text.as_bytes())?;
                            replacement.as_file().set_times(times())?;
                            replacement.persist(&path).map_err(|error| error.error)?;
                        }
                        RaceChange::EditAndRestore | RaceChange::ModuleRestore => {
                            std::fs::write(&path, &changed)?;
                            std::fs::File::options()
                                .write(true)
                                .open(&path)?
                                .set_times(times())?;
                            std::fs::write(&path, &text)?;
                            std::fs::File::options()
                                .write(true)
                                .open(&path)?
                                .set_times(times())?;
                        }
                        RaceChange::RestoredMtime => {
                            std::fs::write(&path, &changed)?;
                            std::fs::File::options()
                                .write(true)
                                .open(&path)?
                                .set_times(times())?;
                        }
                        _ => unreachable!(),
                    }
                    let after = std::fs::metadata(&path)?;
                    assert_eq!(after.len(), before.len());
                    assert_eq!(
                        after.modified()?,
                        before.modified()?,
                        "mtime must be restored exactly"
                    );
                    if matches!(change, RaceChange::Replacement) {
                        assert_ne!(after.ino(), before.ino());
                    } else {
                        assert_eq!(after.ino(), before.ino());
                        assert_ne!(
                            (after.ctime(), after.ctime_nsec()),
                            (before.ctime(), before.ctime_nsec())
                        );
                    }
                    if matches!(change, RaceChange::RestoredMtime) {
                        "helper-v2"
                    } else {
                        "helper-v1"
                    }
                }
            };
            std::fs::write(&resume, "resume")?;
            let first_bytes = tokio::time::timeout(Duration::from_secs(60), work).await???;
            let first: serde_json::Value =
                serde_json::from_str(&session.run_bytes(first_bytes).await?)?;
            assert_eq!(
                first["body"],
                format!("explicit-v1:{expected}:embedded-v1"),
                "first result must be current: {action}, {change:?}"
            );
            if action == "build" {
                assert!(
                    session.counts().1 >= 2,
                    "stale compiler output must be retried: {change:?}"
                );
            }
            #[cfg(unix)]
            if matches!(change, RaceChange::ModuleRestore) {
                assert!(
                    session.go_context.module_configuration_invocations() >= 2,
                    "restored module metadata must refresh Go's configuration query: {action}"
                );
            }
            let session = Arc::try_unwrap(session).ok().unwrap();
            session.stop().await;
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn generated_entry_reuses_original_inputs_and_compiler_cache() -> Result<()> {
    let session = Session::new().await?;
    session
        .replace("cmd/files/main.go", "func main()", "func handle()")
        .await?;
    let generated = BTreeMap::from([(
        rcstr!("cmd/files/zz_generated.go"),
        rcstr!("package main\nfunc main() { handle() }\n"),
    )]);
    let files = ["cmd/files/main.go", "cmd/files/helper.go"];
    let first = session.fetch_generated(&files, generated.clone()).await?;
    let counts = session.counts();
    assert_eq!(
        first,
        session.fetch_generated(&files, generated.clone()).await?
    );
    assert_eq!(counts, session.counts());
    assert!(!session.project.join("cmd/files/zz_generated.go").exists());
    assert!(session.run_bytes(first).await?.contains("embedded-v1"));
    session
        .write("cmd/files/assets/message.txt", "embedded-overlay-v2")
        .await?;
    let second = session.fetch_generated(&files, generated).await?;
    assert!(
        session
            .run_bytes(second)
            .await?
            .contains("embedded-overlay-v2")
    );
    assert_eq!(session.counts().1, counts.1 + 1);
    Ok(())
}

#[turbo_tasks::function(operation, root)]
fn selected_sources(
    root: FileSystemPath,
    directory: FileSystemPath,
    selection: GoSourceSelection,
    options: GoBuildOptions,
) -> Vc<GoSourceSet> {
    go_source_set(
        root,
        directory,
        selection,
        GoBuildSession::persistent("source-set-test".into(), options),
    )
}
#[turbo_tasks::function(operation, root)]
fn selected_declarations(
    sources: ResolvedVc<GoSourceSet>,
    options: GoBuildOptions,
    files: Vec<RcStr>,
) -> Vc<GoDeclarations> {
    go_declarations(
        *sources,
        files,
        GoBuildSession::persistent("source-set-test".into(), options),
    )
}
#[turbo_tasks::function(operation, root)]
fn selected_exports(sources: ResolvedVc<GoSourceSet>, options: GoBuildOptions) -> Vc<GoExports> {
    go_exports(
        *sources,
        GoBuildSession::persistent("source-set-test".into(), options),
    )
}
#[turbo_tasks::function(operation, root)]
fn selected_bundle(
    sources: ResolvedVc<GoSourceSet>,
    options: GoBuildOptions,
    generated: BTreeMap<RcStr, RcStr>,
) -> Vc<GoBundleResult> {
    go_bundle_from_sources(
        *sources,
        GoBuildSession::persistent("source-set-test".into(), options),
        generated,
    )
}

#[turbo_tasks::function(operation, root)]
fn selected_package_bundle(
    sources: ResolvedVc<GoSourceSet>,
    options: GoBuildOptions,
    alias: RcStr,
    generated: BTreeMap<RcStr, RcStr>,
) -> Vc<GoBundleResult> {
    go_package_bundle_from_sources(
        *sources,
        GoBuildSession::persistent("source-set-test".into(), options),
        alias,
        generated,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn generated_entry_imports_source_directory_as_package() -> Result<()> {
    let session = Session::new().await?;
    // Neither `(group)` nor `[id]` may appear in a Go import path.
    let directory = "app/(group)/café a 100%/[id]";
    let handler = [
        "package route",
        "import (",
        "\t\"embed\"",
        "\t\"example.com/native-fixture/app/internal/greeting\"",
        "\t\"example.com/native-fixture/internal/message\"",
        ")",
        "//go:embed assets/*",
        "var assets embed.FS",
        "func Message() string {",
        "\tasset, _ := assets.ReadFile(\"assets/message.txt\")",
        "\t// Embedded .go files keep their bytes; only package files get line directives.",
        "\tif snippet, _ := assets.ReadFile(\"assets/snippet.go\"); string(snippet) != \"package \
         snippet\\n\" {",
        "\t\tpanic(\"embedded snippet changed: \" + string(snippet))",
        "\t}",
        "\treturn sibling() + \":\" + string(asset) + \":\" + message.Text() + \":\" + \
         greeting.Text() + \":\" + Generated()",
        "}",
    ]
    .join("\n");
    session
        .write(&format!("{directory}/handler.go"), &handler)
        .await?;
    session
        .write(
            &format!("{directory}/sibling.go"),
            "package route\n\nfunc sibling() string { return \"sibling-v1\" }\n",
        )
        .await?;
    session
        .write(&format!("{directory}/assets/message.txt"), "asset-v1")
        .await?;
    session
        .write(
            &format!("{directory}/assets/snippet.go"),
            "package snippet\n",
        )
        .await?;
    // Go excludes this generator from the package, so its package clause does not conflict.
    session
        .write(
            &format!("{directory}/gen.go"),
            "//go:build ignore\n\npackage main\n\nfunc main() {}\n",
        )
        .await?;
    // `app/internal` is only visible to packages below `app`, so the alias must stay there.
    session
        .write(
            "app/internal/greeting/greeting.go",
            "package greeting\n\nfunc Text() string { return \"greeting\" }\n",
        )
        .await?;
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let alias = rcstr!("app/_next_go_route_example");
    let generated = BTreeMap::from([
        (
            rcstr!("app/_next_go_main/main.go"),
            RcStr::from(
                [
                    "package main",
                    "import (",
                    "\t\"fmt\"",
                    "\troute \"example.com/native-fixture/app/_next_go_route_example\"",
                    ")",
                    "func main() { fmt.Print(route.Message()) }",
                ]
                .join("\n"),
            ),
        ),
        (
            rcstr!("app/_next_go_route_example/zz_generated.go"),
            rcstr!("package route\n\nfunc Generated() string { return \"generated\" }\n"),
        ),
    ]);
    let build = || {
        let root = root.clone();
        let options = options.clone();
        let alias = alias.clone();
        let generated = generated.clone();
        let tt = session.tt.clone();
        async move {
            tt.run_once(async move {
                read_with_validated_inputs(
                    || {
                        let root = root.clone();
                        let options = options.clone();
                        let alias = alias.clone();
                        let generated = generated.clone();
                        async move {
                            let sources = selected_sources(
                                root.clone(),
                                root.join(directory)?,
                                GoSourceSelection::Directory,
                                options.clone(),
                            )
                            .resolve()
                            .strongly_consistent()
                            .await?;
                            assert_eq!(
                                sources.await?.module_path.as_deref(),
                                Some("example.com/native-fixture")
                            );
                            selected_package_bundle(sources, options, alias, generated)
                                .read_strongly_consistent()
                                .await
                        }
                    },
                    |value| Some(&**value),
                )
                .await
            })
            .await
        }
    };
    let session_ref = &session;
    let output = move |result: turbo_tasks::ReadRef<GoBundleResult>| {
        let tt = session_ref.tt.clone();
        async move {
            let bytes = tt
                .run_once(async move {
                    let GoBuildOutcome::Success(file) = &result.outcome else {
                        anyhow::bail!("unexpected result: {:?}", result.outcome);
                    };
                    let file = file.await?;
                    let FileContent::Content(file) = &*file else {
                        anyhow::bail!("missing executable");
                    };
                    let mut bytes = vec![];
                    file.read().read_to_end(&mut bytes)?;
                    anyhow::Ok(bytes)
                })
                .await?;
            session_ref.run_bytes(bytes).await
        }
    };
    let first = output(build().await?).await?;
    assert!(
        first.starts_with("sibling-v1:asset-v1:") && first.ends_with(":greeting:generated"),
        "{first}"
    );
    assert!(
        std::fs::read_dir(session.project.join("app"))?.all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("_next_go")),
        "virtual package directories must not be written to the project"
    );
    // Sources, embedded files, and their directory inventories remain compiler inputs.
    session
        .write(
            &format!("{directory}/sibling.go"),
            "package route\n\nfunc sibling() string { return \"sibling-v2\" }\n",
        )
        .await?;
    assert!(
        output(build().await?)
            .await?
            .starts_with("sibling-v2:asset-v1:")
    );
    session
        .write(&format!("{directory}/assets/message.txt"), "asset-v2")
        .await?;
    assert!(
        output(build().await?)
            .await?
            .starts_with("sibling-v2:asset-v2:")
    );
    // Diagnostics name the source files, not the virtual package directory.
    session
        .write(
            &format!("{directory}/sibling.go"),
            "package route\n\nfunc sibling() string { return missing() }\n",
        )
        .await?;
    let result = build().await?;
    let GoBuildOutcome::Failed(message) = &result.outcome else {
        anyhow::bail!("unexpected result: {:?}", result.outcome);
    };
    let expected = session.project.join(directory).join("sibling.go:3:32:");
    assert!(
        message.contains(expected.to_str().unwrap()) && !message.contains("_next_go_route"),
        "{message}"
    );
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn embed_patterns_only_track_entries_they_can_match() -> Result<()> {
    let session = Session::new().await?;
    let directory = "app/[id]";
    session
        .write(
            &format!("{directory}/route.go"),
            &[
                "package route",
                "import \"embed\"",
                "//go:embed message.txt",
                "var message string",
                "//go:embed *.tmpl",
                "var templates embed.FS",
                "func Message() string {",
                "\ta, _ := templates.ReadFile(\"a.tmpl\")",
                "\treturn message + \":\" + string(a)",
                "}",
            ]
            .join("\n"),
        )
        .await?;
    session
        .write(&format!("{directory}/message.txt"), "message-v1")
        .await?;
    session
        .write(&format!("{directory}/a.tmpl"), "tmpl-a")
        .await?;
    // A file pattern or a leading wildcard must not mirror unrelated subtrees, such as
    // `node_modules` beside a `proxy.go` at the project root.
    session
        .write(&format!("{directory}/node_modules/dep/index.js"), "")
        .await?;
    session
        .write(&format!("{directory}/node_modules/dep/nested/index.js"), "")
        .await?;
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let alias = rcstr!("app/_next_go_route_example");
    let generated = BTreeMap::from([(
        rcstr!("app/_next_go_main/main.go"),
        RcStr::from(
            [
                "package main",
                "import (",
                "\t\"fmt\"",
                "\troute \"example.com/native-fixture/app/_next_go_route_example\"",
                ")",
                "func main() { fmt.Print(route.Message()) }",
            ]
            .join("\n"),
        ),
    )]);
    let result = session
        .tt
        .run_once(async move {
            read_with_validated_inputs(
                || {
                    let root = root.clone();
                    let options = options.clone();
                    let alias = alias.clone();
                    let generated = generated.clone();
                    async move {
                        let sources = selected_sources(
                            root.clone(),
                            root.join(directory)?,
                            GoSourceSelection::Directory,
                            options.clone(),
                        )
                        .resolve()
                        .strongly_consistent()
                        .await?;
                        selected_package_bundle(sources, options, alias, generated)
                            .read_strongly_consistent()
                            .await
                    }
                },
                |value| Some(&**value),
            )
            .await
        })
        .await?;
    let executable = result.clone();
    let bytes = session
        .tt
        .run_once(async move {
            let GoBuildOutcome::Success(file) = &executable.outcome else {
                anyhow::bail!("unexpected result: {:?}", executable.outcome);
            };
            let file = file.await?;
            let FileContent::Content(file) = &*file else {
                anyhow::bail!("missing executable");
            };
            let mut bytes = vec![];
            file.read().read_to_end(&mut bytes)?;
            anyhow::Ok(bytes)
        })
        .await?;
    assert_eq!(session.run_bytes(bytes).await?, "message-v1:tmpl-a");
    let is_current = || {
        let result = result.clone();
        session
            .tt
            .run_once(async move { result.is_current().await })
    };
    assert!(is_current().await?, "an unchanged build must be current");
    // Unmatched subtrees are not compiler inputs.
    std::fs::write(
        session
            .project
            .join(directory)
            .join("node_modules/dep/added.js"),
        "",
    )?;
    std::fs::write(
        session
            .project
            .join(directory)
            .join("node_modules/dep/nested/added.js"),
        "",
    )?;
    assert!(is_current().await?, "unmatched subtrees must not be inputs");
    // The directory a wildcard element is matched against remains an input.
    std::fs::write(session.project.join(directory).join("b.tmpl"), "tmpl-b")?;
    assert!(!is_current().await?, "new wildcard matches must be noticed");
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn go_mod_without_module_path_is_reported() -> Result<()> {
    let session = Session::new().await?;
    let directory = "app/no-module";
    session
        .write(&format!("{directory}/go.mod"), "go 1.24\n")
        .await?;
    session
        .write(&format!("{directory}/route.go"), "package route\n")
        .await?;
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let error = session
        .tt
        .run_once(async move {
            selected_sources(
                root.clone(),
                root.join(directory)?,
                GoSourceSelection::Directory,
                options,
            )
            .read_strongly_consistent()
            .await
        })
        .await
        .expect_err("a go.mod without a module path must not select sources");
    let expected = format!(
        "{}: no module declaration in go.mod",
        session.project.join(directory).join("go.mod").display()
    );
    assert!(format!("{error:?}").contains(&expected), "{error:?}");
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn selected_declarations_follow_package_file_selection() -> Result<()> {
    let session = Session::new().await?;
    let directory = "app/[id]";
    let source = "package route\nconst MaxDuration int64 = 30\nconst Negative = -5\nconst \
                  Positive = +5\nconst Minimum = -9223372036854775808\nconst Hex = -0x2a\nconst \
                  Underscore = -1_000\nconst Overflow = -9223372036854775809\nconst \
                  PositiveOverflow = +9223372036854775808\nconst Computed = -(1 + 2)\nfunc GET() \
                  {}\n";
    for (name, source) in [
        ("route.go", source),
        (
            "gen.go",
            "//go:build ignore\n\npackage main\nfunc main() {}\n",
        ),
        ("other_plan9.go", "package other\nfunc POST() {}\n"),
        ("cgo.go", "package route\nimport \"C\"\nfunc PUT() {}\n"),
        // Go test files are never parsed: not reported in `packages`, not compiled into the
        // package. Valid Go keeps this independent of the parser's error recovery, so a
        // regression in the `_test.go` filter shows up in the `packages` list and the two
        // assertions below rather than only as a syntax error.
        (
            "ignored_test.go",
            "package testonly\nfunc NotAHandler() {}\nconst NotAValue = 1\n",
        ),
    ] {
        session
            .write(&format!("{directory}/{name}"), source)
            .await?;
    }
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let analyze = || {
        let root = root.clone();
        let options = options.clone();
        session.tt.run_once(async move {
            let sources = selected_sources(
                root.clone(),
                root.join(directory)?,
                GoSourceSelection::Directory,
                options.clone(),
            )
            .resolve()
            .strongly_consistent()
            .await?;
            let files = sources.await?.files.keys().cloned().collect();
            let declarations = selected_declarations(sources, options, files)
                .read_strongly_consistent()
                .await?;
            Ok(declarations)
        })
    };
    let declarations = analyze().await?;
    // Every parsed file is reported; only files Go compiles into the package are selected.
    assert_eq!(
        declarations.packages,
        vec![rcstr!("main"), rcstr!("other"), rcstr!("route")]
    );
    assert_eq!(declarations.selected_packages, vec![rcstr!("route")]);
    assert_eq!(declarations.selected_functions, vec![rcstr!("GET")]);
    assert!(
        !declarations.values.contains_key("NotAValue"),
        "_test.go files must not be parsed"
    );
    assert!(
        !declarations.functions.contains(&rcstr!("NotAHandler")),
        "_test.go files must not be parsed"
    );
    assert!(matches!(
        declarations.values["MaxDuration"].value,
        GoValue::Int { value: 30, .. }
    ));
    assert_eq!(
        declarations.values["MaxDuration"].type_name.as_deref(),
        Some("int64")
    );
    let negative = &declarations.values["Negative"];
    assert_eq!(
        negative.pos,
        GoSourcePosition {
            file: rcstr!("app/[id]/route.go"),
            offset: source.find("Negative").unwrap() as u32,
            line: 3,
            column: 7,
        }
    );
    assert_eq!(
        negative.value.pos(),
        &GoSourcePosition {
            file: rcstr!("app/[id]/route.go"),
            offset: source.find("-5").unwrap() as u32,
            line: 3,
            column: 18,
        }
    );
    for (name, expected) in [
        ("Negative", -5),
        ("Positive", 5),
        ("Minimum", i64::MIN),
        ("Hex", -42),
        ("Underscore", -1000),
    ] {
        assert!(
            matches!(declarations.values[name].value, GoValue::Int { value, .. } if value == expected),
            "{name} should be {expected}"
        );
    }
    for name in ["Overflow", "PositiveOverflow", "Computed"] {
        assert!(matches!(
            declarations.values[name].value,
            GoValue::Unsupported { .. }
        ));
    }
    // Go checks the package clause of cgo files even when cgo is disabled.
    session
        .write(
            &format!("{directory}/cgo.go"),
            "package api\nimport \"C\"\nfunc PUT() {}\n",
        )
        .await?;
    for handler in ["GET", "Proxy"] {
        session
            .write(
                &format!("{directory}/route.go"),
                &format!("package api\nfunc {handler}() {{ var value = }}\n"),
            )
            .await?;
        let declarations = analyze().await?;
        assert_eq!(declarations.selected_packages, vec![rcstr!("api")]);
        assert_eq!(declarations.selected_functions, vec![RcStr::from(handler)]);
        assert!(!declarations.syntax_errors.is_empty());
    }
    session
        .write(
            &format!("{directory}/route.go"),
            "package api\nfunc GET() {}\n",
        )
        .await?;
    let declarations = analyze().await?;
    assert_eq!(declarations.selected_packages, vec![rcstr!("api")]);
    assert!(declarations.syntax_errors.is_empty());
    session
        .write(
            &format!("{directory}/route.go"),
            "this is not a package clause\n",
        )
        .await?;
    let declarations = analyze().await?;
    assert!(declarations.selected_packages.is_empty());
    assert!(!declarations.syntax_errors.is_empty());
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn selected_package_bundle_recovers_syntax_errors() -> Result<()> {
    // Keep bundle validation in its own session. Its invalidations may overlap a subsequent
    // declaration read, which intentionally accepts an immutable source snapshot without doing
    // the live-input validation performed below.
    let session = Session::new().await?;
    let directory = "app/[id]";
    for (name, source) in [
        ("route.go", "package route\nfunc GET() {}\n"),
        (
            "gen.go",
            "//go:build ignore\n\npackage main\nfunc main() {}\n",
        ),
        ("other_plan9.go", "package other\nfunc POST() {}\n"),
        ("cgo.go", "package api\nimport \"C\"\nfunc PUT() {}\n"),
    ] {
        session
            .write(&format!("{directory}/{name}"), source)
            .await?;
    }
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let tt = session.tt.clone();
    let build = || {
        let root = root.clone();
        let options = options.clone();
        let generated = BTreeMap::from([
            (
                rcstr!("app/_next_go_route/zz_generated.go"),
                // A fixed fixture value rather than a package name recovered from a declaration
                // read: reading declarations here would reintroduce the overlapping invalidations
                // the split removes. It matches what the declaration test asserts for the same
                // source state.
                rcstr!("package api\n"),
            ),
            (
                rcstr!("app/_next_go_main/main.go"),
                rcstr!(
                    "package main\nimport _ \
                     \"example.com/native-fixture/app/_next_go_route\"\nfunc main() {}\n"
                ),
            ),
        ]);
        let tt = tt.clone();
        async move {
            tt.run_once(async move {
                read_with_validated_inputs(
                    || {
                        let root = root.clone();
                        let options = options.clone();
                        let generated = generated.clone();
                        async move {
                            let sources = selected_sources(
                                root.clone(),
                                root.join(directory)?,
                                GoSourceSelection::Directory,
                                options.clone(),
                            )
                            .resolve()
                            .strongly_consistent()
                            .await?;
                            selected_package_bundle(
                                sources,
                                options,
                                rcstr!("app/_next_go_route"),
                                generated,
                            )
                            .read_strongly_consistent()
                            .await
                        }
                    },
                    |value| Some(&**value),
                )
                .await
            })
            .await
        }
    };
    for handler in ["GET", "Proxy"] {
        session
            .write(
                &format!("{directory}/route.go"),
                &format!("package api\nfunc {handler}() {{ var value = }}\n"),
            )
            .await?;
        // Go reports the source's own syntax error: the generated package clause matches the
        // fixture above, so a package mismatch must not mask it.
        let result = build().await?;
        let GoBuildOutcome::Failed(message) = &result.outcome else {
            anyhow::bail!("unexpected result: {:?}", result.outcome);
        };
        assert!(
            message.contains("route.go:2:") && message.contains("syntax error"),
            "{message}"
        );
        assert!(
            !message.contains("found packages") && !message.contains("zz_generated.go"),
            "{message}"
        );
    }
    session
        .write(
            &format!("{directory}/route.go"),
            "package api\nfunc GET() {}\n",
        )
        .await?;
    assert!(matches!(build().await?.outcome, GoBuildOutcome::Success(_)));
    session.stop().await;
    Ok(())
}

/// Derive the consumer's generated dispatch from the analysis, as a route shim generator does:
/// the package clause and the handler methods both come from the declarations.
fn go_dispatch_from_declarations(declarations: &GoDeclarations) -> RcStr {
    let package = declarations
        .selected_packages
        .first()
        .map_or("route", |name| name.as_str());
    let methods = declarations
        .selected_functions
        .iter()
        .map(|method| format!("\t\"{method}\": {method},"))
        .collect::<Vec<_>>()
        .join("\n");
    RcStr::from(
        [
            format!("package {package}"),
            "func NextGoDispatch() map[string]func() string {".to_owned(),
            "\treturn map[string]func() string{".to_owned(),
            methods,
            "\t}".to_owned(),
            "}".to_owned(),
        ]
        .join("\n"),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn analyzed_sources_and_generated_dispatch_share_one_identity() -> Result<()> {
    let session = Session::new().await?;
    let directory = "app/(group)/[id]";
    std::fs::create_dir_all(session.project.join(directory))?;
    // An importable package, not `main`: the aliased bundle imports it, and the derived dispatch
    // takes its package clause from the declarations.
    let handler_v1 = "package route\nconst Version = \"v1\"\nfunc GET() string { return \"v1\" \
                      }\ntype Handler struct{}\nfunc (Handler) POST() {}\n";
    session
        .write(&format!("{directory}/handler.go"), handler_v1)
        .await?;
    // Excluded by its build constraint and by the `_windows.go` suffix: the aliased package
    // build mirrors the whole source directory, so Go parses this file even though the selection
    // and the declarations exclude it. It must therefore be syntactically valid to be skippable.
    // The `_test.go` suffix exclusion is pinned separately by the declaration-only test, which
    // performs no bundle builds.
    session
        .write(
            &format!("{directory}/ignored_windows.go"),
            "//go:build ignore\n\npackage excluded\nfunc NotAHandler() {}\n",
        )
        .await?;
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let capture = || {
        let root = root.clone();
        let options = options.clone();
        let tt = session.tt.clone();
        async move {
            tt.run_once(async move {
                selected_sources(
                    root.clone(),
                    root.join(directory)?,
                    GoSourceSelection::Directory,
                    options,
                )
                .resolve()
                .strongly_consistent()
                .await
            })
            .await
        }
    };
    let sources = capture().await?;
    let declarations = session
        .tt
        .run_once({
            let options = options.clone();
            async move {
                selected_declarations(
                    sources,
                    options,
                    vec![format!("{directory}/handler.go").into()],
                )
                .read_strongly_consistent()
                .await
            }
        })
        .await?;
    assert_eq!(declarations.functions, vec![rcstr!("GET")]);
    assert_eq!(declarations.selected_functions, vec![rcstr!("GET")]);
    assert_eq!(declarations.selected_packages, vec![rcstr!("route")]);
    assert_eq!(
        declarations.values["Version"].value,
        GoValue::String {
            pos: GoSourcePosition {
                file: format!("{directory}/handler.go").into(),
                offset: handler_v1.find("\"v1\"").unwrap() as u32,
                line: 2,
                column: 17,
            },
            value: rcstr!("v1"),
        }
    );
    assert!(declarations.syntax_errors.is_empty());
    assert!(
        !declarations
            .selected_functions
            .contains(&rcstr!("NotAHandler")),
        "the build-constrained sibling must not contribute a handler"
    );
    // Generate the dispatch from the analysis rather than hand-writing it: this is what a
    // consumer does, and it is the only way a wrongly derived shim that still compiles can be
    // caught. The package clause and the handler set are both derived, not constants. The alias
    // keeps `(group)` and `[id]` out of the import path.
    let alias = rcstr!("app/_next_go_route");
    let generated = BTreeMap::from([
        (
            RcStr::from(format!("{alias}/zz_next_route_dispatch.go")),
            go_dispatch_from_declarations(&declarations),
        ),
        (
            rcstr!("app/_next_go_main/main.go"),
            rcstr!(
                "package main\nimport (\n\t\"fmt\"\n\troute \
                 \"example.com/native-fixture/app/_next_go_route\"\n)\nfunc main() {\n\tfor _, \
                 method := range []string{\"GET\", \"POST\"} {\n\t\tif handler, ok := \
                 route.NextGoDispatch()[method]; ok {\n\t\t\tfmt.Print(handler())\n\t\t}\n\t}\n}\n"
            ),
        ),
    ]);
    let build = |sources: ResolvedVc<GoSourceSet>, generated| {
        let options = options.clone();
        let alias = alias.clone();
        let tt = session.tt.clone();
        async move {
            tt.run_once(async move {
                selected_package_bundle(sources, options, alias, generated)
                    .read_strongly_consistent()
                    .await
            })
            .await
        }
    };
    // The derived generation serves exactly the handlers its analysis reported: no POST yet.
    let initial = build(sources, generated.clone()).await?;
    assert!(
        matches!(initial.outcome, GoBuildOutcome::Success(_)),
        "unexpected result: {:?}",
        initial.outcome
    );
    assert_eq!(run_package_bundle(&session, initial).await?, "v1");
    // The dispatch was analyzed from v1. A new compiler snapshot must not publish v2 with it.
    // Adding POST changes the analysis, so the derived dispatch must change with it.
    session
        .write(
            &format!("{directory}/handler.go"),
            "package route\nfunc GET() string { return \"v2\" }\nfunc POST() string { return \
             \"p2\" }\n",
        )
        .await?;
    // Refresh discovery before consuming the captured handle. This makes cell reuse
    // deterministic instead of depending on the scheduler's invalidation timing.
    let current = capture().await?;
    let stale = build(sources, generated.clone()).await?;
    assert!(matches!(stale.outcome, GoBuildOutcome::Retry));
    assert_ne!(
        sources, current,
        "source generations must have distinct identities"
    );
    // The edit changed the declarations, so the derived dispatch must be re-derived: the v1 map
    // still compiles but would silently omit POST. Serving both handlers is what proves the
    // consumer's derivation followed the analysis rather than a constant.
    let v2 = build(current, generated.clone()).await?;
    assert!(matches!(v2.outcome, GoBuildOutcome::Success(_)));
    let rederived = session
        .tt
        .run_once({
            let options = options.clone();
            async move {
                let declarations = selected_declarations(
                    current,
                    options.clone(),
                    vec![format!("{directory}/handler.go").into()],
                )
                .read_strongly_consistent()
                .await?;
                anyhow::Ok(go_dispatch_from_declarations(&declarations))
            }
        })
        .await?;
    let dispatch_path: RcStr = format!("{alias}/zz_next_route_dispatch.go").into();
    assert_ne!(
        generated[&dispatch_path], rederived,
        "adding a handler must change the derived dispatch"
    );
    assert!(rederived.contains("\"POST\": POST,"));
    let mut v2_generated = generated.clone();
    v2_generated.insert(dispatch_path, rederived.clone());
    let v2_result = build(current, v2_generated).await?;
    assert_eq!(run_package_bundle(&session, v2_result).await?, "v2p2");
    // The retry below starts from a stale cached attempt, so it must re-derive to serve p3.
    let result = build(current, generated.clone()).await?;
    // An edit after a cached graph read must also recover before publication, without
    // a watcher event or caller-owned retry loop. Re-select and re-analyze on retry.
    std::fs::write(
        session.project.join(directory).join("handler.go"),
        "package route\nfunc GET() string { return \"v3\" }\nfunc POST() string { return \"p3\" \
         }\n",
    )?;
    let result = session
        .tt
        .run_once({
            let root = root.clone();
            let options = options.clone();
            let generated = generated.clone();
            let alias = alias.clone();
            async move {
                let mut cached = Some(result);
                read_with_validated_inputs(
                    || {
                        let cached = cached.take();
                        let root = root.clone();
                        let options = options.clone();
                        let generated = generated.clone();
                        let alias = alias.clone();
                        async move {
                            if let Some(result) = cached {
                                return Ok(result);
                            }
                            let sources = selected_sources(
                                root.clone(),
                                root.join(directory)?,
                                GoSourceSelection::Directory,
                                options.clone(),
                            )
                            .resolve()
                            .strongly_consistent()
                            .await?;
                            let declarations = selected_declarations(
                                sources,
                                options.clone(),
                                vec![format!("{directory}/handler.go").into()],
                            )
                            .read_strongly_consistent()
                            .await?;
                            // The re-read must observe the handler the edit added, otherwise
                            // re-deriving below would silently drop it.
                            assert!(
                                declarations.selected_functions.contains(&rcstr!("POST")),
                                "the retry must re-read the edited declarations"
                            );
                            // Re-derive on retry, as the consumer does: reusing the old dispatch
                            // here would silently drop the handler added by the edit.
                            let mut generated = generated.clone();
                            generated.insert(
                                RcStr::from(format!("{alias}/zz_next_route_dispatch.go")),
                                go_dispatch_from_declarations(&declarations),
                            );
                            selected_package_bundle(
                                sources,
                                options.clone(),
                                alias.clone(),
                                generated,
                            )
                            .read_strongly_consistent()
                            .await
                        }
                    },
                    |value| Some(&**value),
                )
                .await
            }
        })
        .await?;
    let executable_result = result.clone();
    let bytes = session
        .tt
        .run_once(async move {
            let GoBuildOutcome::Success(file) = &executable_result.outcome else {
                anyhow::bail!("unexpected result: {:?}", executable_result.outcome);
            };
            let file = file.await?;
            let FileContent::Content(file) = &*file else {
                anyhow::bail!("missing executable");
            };
            let mut bytes = vec![];
            file.read().read_to_end(&mut bytes)?;
            anyhow::Ok(bytes)
        })
        .await?;
    assert_eq!(session.run_bytes(bytes).await?, "v3p3");
    // A newly selected sibling also invalidates the existing artifact's publication token.
    session
        .write(
            &format!("{directory}/other_windows.go"),
            "//go:build excluded\n\npackage route\nfunc DELETE() {}\n",
        )
        .await?;
    session
        .tt
        .run_once(async move {
            assert!(!result.validate().await?);
            anyhow::Ok(())
        })
        .await?;
    let current = capture().await?;
    let (both, entrypoint) = session
        .tt
        .run_once({
            let options = options.clone();
            async move {
                let analyze = |files: &[&str]| {
                    selected_declarations(
                        current,
                        options.clone(),
                        files
                            .iter()
                            .map(|file| format!("{directory}/{file}").into())
                            .collect(),
                    )
                    .read_strongly_consistent()
                };
                anyhow::Ok((
                    analyze(&["handler.go", "other_windows.go"]).await?,
                    analyze(&["handler.go"]).await?,
                ))
            }
        })
        .await?;
    assert_eq!(
        both.functions,
        vec![rcstr!("DELETE"), rcstr!("GET"), rcstr!("POST")]
    );
    // Selected siblings are compiled but only the requested files are parsed.
    assert_eq!(entrypoint.functions, vec![rcstr!("GET"), rcstr!("POST")]);
    // Creating a nearer go.mod must reselect the module even though no source bytes changed.
    session
        .write(
            &format!("{directory}/go.mod"),
            "module example.com/nearer\ngo 1.24\n",
        )
        .await?;
    let nearest = capture().await?;
    let invalid_cache = session.project.join(directory).join("compiler-cache");
    let mut invalid_options = options.clone();
    invalid_options.cache = invalid_cache.to_str().unwrap().into();
    let invalid_root = root.clone();
    let error = session
        .tt
        .run_once(async move {
            selected_sources(
                invalid_root.clone(),
                invalid_root.join(directory)?,
                GoSourceSelection::Directory,
                invalid_options,
            )
            .read_strongly_consistent()
            .await
        })
        .await
        .unwrap_err();
    assert!(format!("{error:#}").contains("Go build cache must be outside"));
    assert!(
        !invalid_cache.exists(),
        "source analysis must reject the cache before creating it"
    );
    session
        .tt
        .run_once(async move {
            assert!(nearest.await?.files.contains_key("handler.go"));
            anyhow::Ok(())
        })
        .await?;
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_tools_target_suffixes_and_shared_watcher_leases() -> Result<()> {
    let session = Session::new().await?;
    let tool = session.go_context.go.clone();
    session
        .tt
        .run_once(async move {
            shared_pool_operation(tool)
                .resolve()
                .strongly_consistent()
                .await?;
            anyhow::Ok(())
        })
        .await?;
    session.stop().await;
    Ok(())
}

#[turbo_tasks::function(operation, root)]
async fn shared_pool_operation(tool: RcStr) -> Result<Vc<turbo_tasks::Completion>> {
    let pool = GoSessionPool::new();
    let other = GoSessionPool::new();
    let options = GoToolchainOptions {
        go: tool,
        tags: rcstr!(""),
        poll_interval_ms: Some(50),
    };
    let host = pool
        .await?
        .session(rcstr!("host-target-test"), options.clone(), None, true)
        .await?;
    let target = pool
        .await?
        .session(
            rcstr!("host-target-test"),
            options.clone(),
            Some(GoTarget::new(rcstr!("windows"), rcstr!("arm64"))?),
            true,
        )
        .await?;
    let independent = other
        .await?
        .session(rcstr!("independent-owner"), options, None, true)
        .await?;
    assert_eq!(target.await?.go_context.exe_suffix, rcstr!(".exe"));
    assert_eq!(
        host.await?.go_context.goos,
        std::env::consts::OS.replace("macos", "darwin").as_str()
    );
    pool.await?.shutdown().await?;
    assert!(host.await?.go_context.is_cancelled());
    assert!(target.await?.go_context.is_cancelled());
    assert!(!independent.await?.go_context.is_cancelled());
    // The remaining lease still owns a working filesystem watcher and can release it.
    independent
        .await?
        .go_context
        .start_module_cache_watching()
        .await?;
    other.await?.shutdown().await?;
    Ok(turbo_tasks::Completion::new())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn root_package_ignores_framework_output_directories() -> Result<()> {
    let mut session = Session::new().await?;
    session
        .write(
            "main.go",
            "package main\nimport \"fmt\"\nfunc main() { fmt.Print(\"root-v1\") }\n",
        )
        .await?;
    std::fs::create_dir_all(session.project.join(".next"))?;
    std::fs::write(session.project.join(".next/output.go"), "not Go source")?;
    let path: RcStr = session.project.to_string_lossy().into_owned().into();
    session.fs = session
        .tt
        .run_once(async move {
            framework_filesystem(path)
                .resolve()
                .strongly_consistent()
                .await
        })
        .await?;
    let first = session
        .fetch_generated(&["main.go"], BTreeMap::new())
        .await?;
    assert_eq!(session.run_bytes(first).await?, "root-v1");
    let builds = session.counts().1;
    session
        .write(".next/other.go", "still not a source")
        .await?;
    let unchanged = session
        .fetch_generated(&["main.go"], BTreeMap::new())
        .await?;
    assert_eq!(session.run_bytes(unchanged).await?, "root-v1");
    assert_eq!(session.counts().1, builds);
    session
        .write(
            "main.go",
            "package main\nimport \"fmt\"\nfunc main() { fmt.Print(\"root-v2\") }\n",
        )
        .await?;
    let updated = session
        .fetch_generated(&["main.go"], BTreeMap::new())
        .await?;
    assert_eq!(session.run_bytes(updated).await?, "root-v2");
    Ok(())
}

#[turbo_tasks::function(operation, root)]
fn framework_filesystem(path: RcStr) -> Vc<DiskFileSystem> {
    DiskFileSystem::new_with_options(
        rcstr!("go-framework-root"),
        Vc::cell(path),
        vec![rcstr!(".next")],
        DiskWatcherConfig::default(),
        DiskFileSystemMap::empty(),
    )
}

#[turbo_tasks::function(operation, root)]
fn selected_packages_bundle(
    packages: BTreeMap<RcStr, ResolvedVc<GoSourceSet>>,
    options: GoBuildOptions,
    entrypoint: RcStr,
    generated: BTreeMap<RcStr, RcStr>,
) -> Vc<GoBundleResult> {
    go_packages_bundle_from_sources(
        packages,
        GoBuildSession::persistent("source-set-test".into(), options),
        entrypoint,
        generated,
    )
}

/// Directory of the generated `main` package in multi-package tests.
const MAIN: &str = "_next_go/main";

/// Read one attempt against the current source sets.
async fn read_package_build(
    root: &FileSystemPath,
    options: &GoBuildOptions,
    directories: &[(RcStr, RcStr)],
    entrypoint: &RcStr,
    generated: &BTreeMap<RcStr, RcStr>,
) -> Result<turbo_tasks::ReadRef<GoBundleResult>> {
    let mut packages = BTreeMap::new();
    for (alias, directory) in directories {
        let sources = selected_sources(
            root.clone(),
            root.join(directory)?,
            GoSourceSelection::Directory,
            options.clone(),
        )
        .resolve()
        .strongly_consistent()
        .await?;
        packages.insert(alias.clone(), sources);
    }
    selected_packages_bundle(
        packages,
        options.clone(),
        entrypoint.clone(),
        generated.clone(),
    )
    .read_strongly_consistent()
    .await
}

/// Select every directory and compile them as packages of one executable, keyed by alias.
async fn build_packages(
    session: &Session,
    directories: &[(&str, &str)],
    entrypoint: &str,
    generated: &BTreeMap<RcStr, RcStr>,
) -> Result<turbo_tasks::ReadRef<GoBundleResult>> {
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let directories: Vec<_> = directories
        .iter()
        .map(|(alias, directory)| (RcStr::from(*alias), RcStr::from(*directory)))
        .collect();
    let generated = generated.clone();
    let entrypoint = RcStr::from(entrypoint);
    session
        .tt
        .run_once(async move {
            read_with_validated_inputs(
                || read_package_build(&root, &options, &directories, &entrypoint, &generated),
                |value| Some(&**value),
            )
            .await
        })
        .await
}

async fn run_package_bundle(
    session: &Session,
    result: turbo_tasks::ReadRef<GoBundleResult>,
) -> Result<String> {
    let bytes = session
        .tt
        .run_once(async move {
            let GoBuildOutcome::Success(file) = &result.outcome else {
                anyhow::bail!("unexpected result: {:?}", result.outcome);
            };
            let file = file.await?;
            let FileContent::Content(file) = &*file else {
                anyhow::bail!("missing executable");
            };
            let mut bytes = vec![];
            file.read().read_to_end(&mut bytes)?;
            anyhow::Ok(bytes)
        })
        .await?;
    session.run_bytes(bytes).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn multi_package_build_retries_when_one_source_set_changes() -> Result<()> {
    use std::time::Duration;

    let mut session = Session::new().await?;
    let directories = [
        ("_next_go/first", "app/first"),
        ("_next_go/second", "app/second"),
    ];
    session
        .write(
            "app/first/route.go",
            "package route\nfunc Name() string { return \"first\" }\n",
        )
        .await?;
    session
        .write(
            "app/second/route.go",
            "package route\nfunc Name() string { return \"second\" }\n",
        )
        .await?;
    // Go ignores files whose names start with an underscore. Only the second source set
    // observes these bytes, so compiler input validation alone cannot catch this edit.
    let analysis_input = "app/second/_analysis.go";
    session
        .write(analysis_input, "package route\nconst Version = 1\n")
        .await?;
    let generated = BTreeMap::from([(
        rcstr!("_next_go/main/main.go"),
        rcstr!(
            "package main\nimport (\n \"fmt\"\n first \
             \"example.com/native-fixture/_next_go/first\"\n second \
             \"example.com/native-fixture/_next_go/second\"\n)\nfunc main() { \
             fmt.Print(first.Name(), \":\", second.Name()) }\n"
        ),
    )]);
    let (_tools, wrapper) = controlled_go(&session.go_context).await?;
    let control = session.temp.path();
    std::fs::write(
        controlled_go_sidecar(&wrapper, "control-path"),
        control.to_str().unwrap(),
    )?;
    std::fs::write(control.join("stall"), "")?;
    session.go_context.go = wrapper.to_string_lossy().into_owned().into();

    let build =
        session.tt.run_once({
            let root = FileSystemPath {
                fs: ResolvedVc::upcast(session.fs),
                path: rcstr!(""),
            };
            let options = session.go_context.options.clone();
            let generated = generated.clone();
            let directories =
                directories.map(|(alias, directory)| (alias.into(), directory.into()));
            async move {
                read_package_build(&root, &options, &directories, &MAIN.into(), &generated).await
            }
        });
    let edit = async {
        // The wrapper holds the first successful go build before Turbopack can publish it.
        while !control.join("ready").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // Bypass Session::write so the result must detect the change without invalidation.
        std::fs::write(
            session.project.join(analysis_input),
            "package route\nconst Version = 200\n",
        )?;
        std::fs::write(control.join("resume"), "")?;
        Ok::<_, anyhow::Error>(())
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(60), async {
        tokio::try_join!(build, edit)
    })
    .await
    .context("waiting for the multi-package build and concurrent edit")??;
    assert!(
        matches!(result.outcome, GoBuildOutcome::Retry),
        "{:?}",
        result.outcome
    );

    let fresh = build_packages(&session, &directories, MAIN, &generated).await?;
    assert_eq!(run_package_bundle(&session, fresh).await?, "first:second");

    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn generated_entry_imports_several_source_directories_as_packages() -> Result<()> {
    let session = Session::new().await?;
    // The dynamic route directories cannot be imported as-is. All three packages use the same
    // name and declare the same identifiers, but each directory stays a separate package.
    let id = "app/(group)/[id]";
    let slug = "app/[...slug]";
    let fixed = "app/fixed";
    session
        .write(
            &format!("{id}/route.go"),
            "package route\n\nimport \
             (\n\t\"embed\"\n\n\t\"example.com/native-fixture/internal/message\"\n)\n\n//go:embed \
             assets/*\nvar assets embed.FS\n\nfunc Name() string {\n\tasset, _ := \
             assets.ReadFile(\"assets/message.txt\")\n\treturn \"id:\" + string(asset) + \":\" + \
             message.Text()\n}\n",
        )
        .await?;
    session
        .write(&format!("{id}/assets/message.txt"), "asset-v1")
        .await?;
    session
        .write(
            &format!("{slug}/route.go"),
            "package route\n\nfunc Name() string { return \"slug:\" + sibling() }\n",
        )
        .await?;
    session
        .write(
            &format!("{slug}/sibling.go"),
            "package route\n\nfunc sibling() string { return \"sibling-v1\" }\n",
        )
        .await?;
    session
        .write(
            &format!("{fixed}/route.go"),
            "package route\n\nfunc Name() string { return \"fixed\" }\n",
        )
        .await?;
    let directories = [
        ("_next_go/route_id", id),
        ("_next_go/route_slug", slug),
        ("_next_go/route_fixed", fixed),
    ];
    // Call each package by ID so this fixture exercises linking and input tracking.
    let mut generated = BTreeMap::from([(
        rcstr!("_next_go/main/main.go"),
        rcstr!(
            r#"package main

import (
	"fmt"
	"strings"

	fixed "example.com/native-fixture/_next_go/route_fixed"
	id "example.com/native-fixture/_next_go/route_id"
	slug "example.com/native-fixture/_next_go/route_slug"
)

func main() {
	routes := map[string]func() string{
		"/fixed": fixed.Run,
		"/[id]": id.Run,
		"/[...slug]": slug.Run,
	}
	var out []string
	for _, id := range []string{"/fixed", "/[id]", "/[...slug]"} {
		out = append(out, id+"="+routes[id]())
	}
	fmt.Print(strings.Join(out, " "))
}
"#
        ),
    )]);
    for (alias, _) in directories {
        generated.insert(
            format!("{alias}/zz_generated.go").into(),
            rcstr!("package route\n\nfunc Run() string { return Name() }\n"),
        );
    }
    let first = build_packages(&session, &directories, MAIN, &generated).await?;
    let builds = session.counts().1;
    assert_eq!(
        run_package_bundle(&session, first).await?,
        "/fixed=fixed /[id]=id:asset-v1:helper-v1 /[...slug]=slug:sibling-v1"
    );
    assert!(
        !session.project.join("_next_go").exists(),
        "virtual package directories must not be written to the project"
    );
    // One build compiles every package, and an unchanged request reuses it.
    build_packages(&session, &directories, MAIN, &generated).await?;
    assert_eq!(session.counts().1, builds);
    // Sources and embedded files of every directory remain compiler inputs.
    session
        .write(
            &format!("{slug}/sibling.go"),
            "package route\n\nfunc sibling() string { return \"sibling-v2\" }\n",
        )
        .await?;
    assert!(
        run_package_bundle(
            &session,
            build_packages(&session, &directories, MAIN, &generated).await?
        )
        .await?
        .contains("/[...slug]=slug:sibling-v2")
    );
    session
        .write(&format!("{id}/assets/message.txt"), "asset-v2")
        .await?;
    assert!(
        run_package_bundle(
            &session,
            build_packages(&session, &directories, MAIN, &generated).await?
        )
        .await?
        .contains("/[id]=id:asset-v2:helper-v1")
    );
    session
        .replace("internal/message/message.go", "helper-v1", "helper-v2")
        .await?;
    assert!(
        run_package_bundle(
            &session,
            build_packages(&session, &directories, MAIN, &generated).await?
        )
        .await?
        .contains("/[id]=id:asset-v2:helper-v2")
    );
    // Diagnostics name the failing source file, not a virtual package directory.
    session
        .write(
            &format!("{slug}/sibling.go"),
            "package route\n\nfunc sibling() string { return missing() }\n",
        )
        .await?;
    let result = build_packages(&session, &directories, MAIN, &generated).await?;
    let GoBuildOutcome::Failed(message) = &result.outcome else {
        anyhow::bail!("unexpected result: {:?}", result.outcome);
    };
    let expected = session.project.join(slug).join("sibling.go:3");
    assert!(
        message.contains(expected.to_str().unwrap()) && !message.contains("_next_go"),
        "{message}"
    );
    assert!(!message.contains("[id]"), "{message}");
    session
        .write(
            &format!("{slug}/sibling.go"),
            "package route\n\nfunc sibling() string { return \"sibling-v3\" }\n",
        )
        .await?;
    assert!(
        run_package_bundle(
            &session,
            build_packages(&session, &directories, MAIN, &generated).await?
        )
        .await?
        .contains("/[...slug]=slug:sibling-v3")
    );
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn packages_without_go_mod_share_a_generated_module_and_reject_mixed_modules() -> Result<()> {
    let session = Session::new().await?;
    std::fs::remove_file(session.project.join("go.mod"))?;
    let id = "app/a/[id]";
    let slug = "app/b/[...slug]";
    session
        .write(
            &format!("{id}/route.go"),
            "package route\n\nfunc Name() string { return \"id\" }\n",
        )
        .await?;
    session
        .write(
            &format!("{slug}/route.go"),
            "package route\n\nfunc Name() string { return \"slug\" }\n",
        )
        .await?;
    let directories = [("_next_go/route_id", id), ("_next_go/route_slug", slug)];
    // Aliases and the generated go.mod are relative to the directories' common ancestor.
    let generated = BTreeMap::from([
        (
            rcstr!("go.mod"),
            rcstr!("module next-go-route\n\ngo 1.24\n"),
        ),
        (
            rcstr!("_next_go/main/main.go"),
            rcstr!(
                "package main\n\nimport (\n\t\"fmt\"\n\n\tid \
                 \"next-go-route/_next_go/route_id\"\n\tslug \
                 \"next-go-route/_next_go/route_slug\"\n)\n\nfunc main() { fmt.Print(id.Name() + \
                 \",\" + slug.Name()) }\n"
            ),
        ),
    ]);
    let result = build_packages(&session, &directories, MAIN, &generated).await?;
    assert_eq!(run_package_bundle(&session, result).await?, "id,slug");
    assert!(!session.project.join("app/go.mod").exists());
    assert!(!session.project.join("app/_next_go").exists());
    // Go builds one main module, so a directory with its own module cannot join the others.
    session
        .write(
            &format!("{slug}/go.mod"),
            "module example.com/nested\n\ngo 1.24\n",
        )
        .await?;
    let error = build_packages(&session, &directories, MAIN, &generated)
        .await
        .err()
        .context("packages from different modules unexpectedly compiled")?;
    assert!(
        format!("{error:#}").contains("must belong to one Go module"),
        "{error:#}"
    );
    session.stop().await;
    Ok(())
}

/// A generated package that re-exports `Name` from `import`, like the shims Next.js generates
/// so its entrypoint can reach route packages hidden by `internal` visibility.
fn generated_shim(import: &str) -> RcStr {
    format!(
        "package shim\n\nimport next {import:?}\n\nfunc Name() string {{ return next.Name() }}\n"
    )
    .into()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn internal_route_packages_are_imported_through_generated_packages() -> Result<()> {
    let session = Session::new().await?;
    // `app/internal/greeting` is only visible below `app`.
    session
        .write(
            "app/internal/greeting/greeting.go",
            "package greeting\n\nfunc Text() string { return \"greeting\" }\n",
        )
        .await?;
    let route = |name: &str| {
        format!(
            "package route\n\nimport \"example.com/native-fixture/app/internal/greeting\"\n\nfunc \
             Name() string {{ return \"{name}:\" + greeting.Text() }}\n"
        )
    };
    // A normal route, a route below one `internal` element and one below two of them.
    let id = "app/(group)/[id]";
    let health = "app/internal/health";
    let leaf = "app/internal/deep/internal/leaf";
    session
        .write(&format!("{id}/route.go"), &route("id"))
        .await?;
    session
        .write(&format!("{health}/route.go"), &route("health"))
        .await?;
    session
        .write(&format!("{leaf}/route.go"), &route("leaf"))
        .await?;
    // Aliases stay below every `x` whose `x/internal/...` packages the routes import.
    let directories = [
        ("app/_next_go_route_id", id),
        ("app/internal/health/_next_go_route_health", health),
        ("app/internal/deep/internal/leaf/_next_go_route_leaf", leaf),
    ];
    let module = "example.com/native-fixture";
    let main = |health: &str, leaf: &str| -> RcStr {
        format!(
            "package main\n\nimport (\n\t\"fmt\"\n\n\tid {:?}\n\thealth {:?}\n\tleaf \
             {:?}\n)\n\nfunc main() {{ fmt.Print(id.Name() + \",\" + health.Name() + \",\" + \
             leaf.Name()) }}\n",
            format!("{module}/app/_next_go_route_id"),
            format!("{module}/{health}"),
            format!("{module}/{leaf}"),
        )
        .into()
    };
    // Outside `app`, the entrypoint cannot import the internal route packages directly.
    let direct = BTreeMap::from([(
        rcstr!("_next_go_main_routes/main.go"),
        main(
            "app/internal/health/_next_go_route_health",
            "app/internal/deep/internal/leaf/_next_go_route_leaf",
        ),
    )]);
    let result = build_packages(&session, &directories, "_next_go_main_routes", &direct).await?;
    let GoBuildOutcome::Failed(message) = &result.outcome else {
        anyhow::bail!("unexpected result: {:?}", result.outcome);
    };
    assert!(message.contains("use of internal package"), "{message}");
    // A generated package beside each `internal` element re-exports the package below it, from
    // the deepest element to the shallowest. The entrypoint imports the outermost one.
    let shimmed = BTreeMap::from([
        (
            rcstr!("_next_go_main_routes/main.go"),
            main("app/_next_go_shim_health", "app/_next_go_shim_leaf_outer"),
        ),
        (
            rcstr!("app/_next_go_shim_health/shim.go"),
            generated_shim(&format!(
                "{module}/app/internal/health/_next_go_route_health"
            )),
        ),
        (
            rcstr!("app/internal/deep/_next_go_shim_leaf_inner/shim.go"),
            generated_shim(&format!(
                "{module}/app/internal/deep/internal/leaf/_next_go_route_leaf"
            )),
        ),
        (
            rcstr!("app/_next_go_shim_leaf_outer/shim.go"),
            generated_shim(&format!(
                "{module}/app/internal/deep/_next_go_shim_leaf_inner"
            )),
        ),
    ]);
    let result = build_packages(&session, &directories, "_next_go_main_routes", &shimmed).await?;
    assert_eq!(
        run_package_bundle(&session, result).await?,
        "id:greeting,health:greeting,leaf:greeting"
    );
    for directory in ["app", "app/internal", "app/internal/deep", ""] {
        assert!(
            std::fs::read_dir(session.project.join(directory))?.all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("_next_go")),
            "generated packages must not be written to {directory}"
        );
    }
    // Shared `internal` packages stay compiler inputs of every route.
    session
        .replace(
            "app/internal/greeting/greeting.go",
            "\"greeting\"",
            "\"hello\"",
        )
        .await?;
    let result = build_packages(&session, &directories, "_next_go_main_routes", &shimmed).await?;
    assert_eq!(
        run_package_bundle(&session, result).await?,
        "id:hello,health:hello,leaf:hello"
    );
    session.stop().await;
    Ok(())
}

async fn scan_exports(session: &Session, directory: &str) -> Result<ReadRef<GoExports>> {
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let directory = root.join(directory)?;
    let options = session.go_context.options.clone();
    session
        .tt
        .run_once(async move {
            let sources = selected_sources(
                root,
                directory,
                GoSourceSelection::Directory,
                options.clone(),
            )
            .resolve()
            .strongly_consistent()
            .await?;
            selected_exports(sources, options)
                .read_strongly_consistent()
                .await
        })
        .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn exports_scan_reports_supported_and_rejected_functions() -> Result<()> {
    let session = Session::new().await?;
    let directory = "internal/exported";
    session
        .write(
            &format!("{directory}/misspelled.go"),
            "package exported\nfunc Echo(text strng) strng { return text }\n",
        )
        .await?;
    let exports = scan_exports(&session, directory).await?;
    assert_eq!(exports.package, rcstr!("exported"));
    let summary = |name: &str| {
        let function = exports
            .functions
            .iter()
            .find(|function| function.name == name)
            .unwrap();
        let parameters = function
            .parameters
            .iter()
            .map(|parameter| format!("{} {}", parameter.name, parameter.r#type))
            .collect::<Vec<_>>();
        (
            parameters,
            function.results.clone(),
            function.r#async,
            function.position.line,
        )
    };
    let names = exports
        .functions
        .iter()
        .map(|function| function.name.as_str())
        .collect::<Vec<_>>();
    // The misspelled type is the compiler's to report, so `Echo` passes the scan.
    assert_eq!(names, ["Echo", "Locate", "Sum"]);
    assert_eq!(
        summary("Sum"),
        (
            vec!["values []int".into()],
            vec![rcstr!("int"), rcstr!("error")],
            false,
            13
        )
    );
    assert_eq!(
        summary("Locate"),
        (
            vec!["name string".into()],
            vec![rcstr!("*Point"), rcstr!("error")],
            true,
            21
        )
    );
    assert_eq!(
        summary("Echo"),
        (vec!["text strng".into()], vec![rcstr!("strng")], false, 2)
    );
    let problems = exports
        .problems
        .iter()
        .map(|problem| {
            (
                problem.function.as_deref().unwrap_or_default(),
                problem.message.as_str(),
                problem.position.file.as_str(),
                problem.position.line,
                problem.position.column,
            )
        })
        .collect::<Vec<_>>();
    let file = "internal/exported/exported.go";
    assert_eq!(
        problems,
        [
            (
                "Drain",
                "parameter values has type chan int: channels aren't supported",
                file,
                25,
                12
            ),
            (
                "Since",
                "parameter start has type time.Time: types from other packages aren't supported \
                 yet",
                file,
                27,
                12
            ),
            (
                "Encode",
                "parameter data has type []byte: byte slices aren't supported, since JSON carries \
                 them as base64 strings",
                file,
                35,
                13
            ),
            (
                "Raw",
                "its result has type Blob: byte slices aren't supported, since JSON carries them \
                 as base64 strings",
                file,
                39,
                12
            ),
            (
                "Wait",
                "parameter until has type Instant: types from other packages aren't supported yet",
                file,
                45,
                11
            ),
        ]
    );
    session.stop().await;
    Ok(())
}

// A `//line` directive doesn't move a problem out of the scanned files: positions are where
// the code physically is, for unsupported exports and for parse errors.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn exports_scan_ignores_line_directives() -> Result<()> {
    let session = Session::new().await?;
    let mut positions = Vec::new();
    for (directory, source) in [
        (
            "internal/drain",
            "package drain\n\n//line .env.local:1\nfunc Drain(values chan int) {}\n",
        ),
        (
            "internal/broken",
            "package broken\n\n//line .env.local:1\nfunc Broken( {\n",
        ),
    ] {
        let file = format!("{directory}/main.go");
        session.write(&file, source).await?;
        let exports = scan_exports(&session, directory).await?;
        positions.extend(exports.problems.iter().map(|problem| {
            (
                problem.position.file.to_string(),
                problem.position.line,
                problem.position.column,
            )
        }));
    }
    assert_eq!(
        positions,
        [
            ("internal/drain/main.go".to_string(), 4, 12),
            ("internal/broken/main.go".to_string(), 4, 14),
        ]
    );
    session.stop().await;
    Ok(())
}

// The scanner can't tell which package a dot-imported type comes from, so `Fetch(c Client)`
// would look like a misspelling and pass. The dot import is a problem at the package instead.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn exports_scan_rejects_dot_imports() -> Result<()> {
    let session = Session::new().await?;
    let exports = scan_exports(&session, "internal/dotimport").await?;
    assert!(exports.functions.is_empty());
    let problems = exports
        .problems
        .iter()
        .map(|problem| {
            (
                problem.function.clone(),
                problem.message.as_str(),
                problem.position.file.as_str(),
                problem.position.line,
                problem.position.column,
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        problems,
        [(
            None,
            "dot imports aren't supported: the scanner can't tell which package a dot-imported \
             type comes from",
            "internal/dotimport/dotimport.go",
            4,
            8
        )]
    );
    session.stop().await;
    Ok(())
}

// Build constraints are applied as `go build` applies them for the host, so a `//go:build
// ignore` program and a file for another GOOS are left out of the package.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn exports_scan_skips_files_excluded_by_build_constraints() -> Result<()> {
    let session = Session::new().await?;
    let directory = "internal/constrained";
    session
        .write(
            &format!("{directory}/constrained.go"),
            "package constrained\n\nfunc Name() string { return \"name\" }\n",
        )
        .await?;
    session
        .write(
            &format!("{directory}/generate.go"),
            "//go:build ignore\n\npackage main\n\nfunc main() {}\n",
        )
        .await?;
    session
        .write(
            &format!("{directory}/watch_plan9.go"),
            "package constrained\n\nfunc Watch(ch chan string) {}\n",
        )
        .await?;
    let exports = scan_exports(&session, directory).await?;
    assert_eq!(exports.package, rcstr!("constrained"));
    let names = exports
        .functions
        .iter()
        .map(|function| function.name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(names, ["Name"]);
    assert!(exports.problems.is_empty(), "{:?}", exports.problems);
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn exports_scan_reports_problem_when_all_files_excluded_by_build_constraints() -> Result<()> {
    let session = Session::new().await?;
    let directory = "internal/allexcluded";
    session
        .write(
            &format!("{directory}/gen.go"),
            "//go:build ignore\n\npackage main\n\nfunc main() {}\n",
        )
        .await?;
    let exports = scan_exports(&session, directory).await?;
    assert!(exports.functions.is_empty());
    assert_eq!(exports.problems.len(), 1);
    assert!(
        exports.problems[0]
            .message
            .contains("no Go source files match the target platform"),
        "{:?}",
        exports.problems
    );
    assert_eq!(
        exports.problems[0].position.file,
        "internal/allexcluded/gen.go"
    );
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn exports_scan_handles_embedded_struct_fields_like_encoding_json() -> Result<()> {
    let session = Session::new().await?;
    let directory = "internal/embedded";
    session
        .write(
            &format!("{directory}/embedded.go"),
            [
                "package embedded",
                "",
                "type hiddenChan chan int",
                "type Safe struct {",
                "\thiddenChan",
                "\tA int",
                "}",
                "type inner struct {",
                "\tA   int",
                "\tbad chan int",
                "}",
                "type GoodVal struct {",
                "\tinner",
                "}",
                "type BadPtr struct {",
                "\t*inner",
                "}",
                "func AcceptSafe(s Safe) Safe { return s }",
                "func AcceptGoodVal(g GoodVal) GoodVal { return g }",
                "func RejectBadPtr(b BadPtr) {}",
            ]
            .join("\n")
            .as_str(),
        )
        .await?;
    let exports = scan_exports(&session, directory).await?;
    let names = exports
        .functions
        .iter()
        .map(|function| function.name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(names, ["AcceptGoodVal", "AcceptSafe"]);
    assert_eq!(exports.problems.len(), 1, "{:?}", exports.problems);
    assert_eq!(
        exports.problems[0].function.as_deref(),
        Some("RejectBadPtr")
    );
    assert!(
        exports.problems[0]
            .message
            .contains("embedded pointer to unexported struct"),
        "{:?}",
        exports.problems
    );
    session.stop().await;
    Ok(())
}

#[turbo_tasks::value(shared)]
struct MultiBuildResult {
    builds: Vec<GoBundleResult>,
    second_source: RcStr,
}

#[turbo_tasks::function(operation, root)]
async fn read_two_source_builds(
    root: FileSystemPath,
    options: GoBuildOptions,
) -> Result<Vc<MultiBuildResult>> {
    let session = GoBuildSession::persistent(rcstr!("multi-build-validation"), options);
    let first = go_source_set(
        root.clone(),
        root.join("pkg/first")?,
        GoSourceSelection::Directory,
        session,
    )
    .to_resolved()
    .await?;
    let second = go_source_set(
        root.clone(),
        root.join("pkg/second")?,
        GoSourceSelection::Directory,
        session,
    )
    .to_resolved()
    .await?;
    let second_source = second
        .await?
        .files
        .get("pkg/second/second.go")
        .cloned()
        .unwrap_or_default();
    let first_build = go_source_failure(*first, session, rcstr!("first")).await?;
    let second_build = go_source_failure(*second, session, rcstr!("second")).await?;
    Ok(MultiBuildResult {
        builds: vec![(*first_build).clone(), (*second_build).clone()],
        second_source,
    }
    .cell())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn read_with_validated_builds_retries_when_any_build_is_stale() -> Result<()> {
    let session = Session::new().await?;
    session
        .write("pkg/first/first.go", "package first\nconst A = 1\n")
        .await?;
    session
        .write("pkg/second/second.go", "package second\nconst B = 1\n")
        .await?;
    let root = FileSystemPath {
        fs: ResolvedVc::upcast(session.fs),
        path: rcstr!(""),
    };
    let options = session.go_context.options.clone();
    let initial = session
        .tt
        .run_once({
            let root = root.clone();
            let options = options.clone();
            async move {
                read_with_validated_builds(
                    || {
                        read_two_source_builds(root.clone(), options.clone())
                            .read_strongly_consistent()
                    },
                    |value| value.builds.as_slice(),
                )
                .await
            }
        })
        .await?;
    assert!(initial.second_source.contains("const B = 1"));

    // Modify the second package directly on disk without invalidating the DiskFileSystem so
    // the memoized operation is stale until `read_with_validated_builds` validates every entry.
    std::fs::write(
        session.project.join("pkg/second/second.go"),
        "package second\nconst B = 200\n",
    )?;
    let updated = session
        .tt
        .run_once(async move {
            read_with_validated_builds(
                || read_two_source_builds(root.clone(), options.clone()).read_strongly_consistent(),
                |value| value.builds.as_slice(),
            )
            .await
        })
        .await?;
    assert!(
        updated.second_source.contains("const B = 200"),
        "expected retried read to observe updated second package, got: {}",
        updated.second_source
    );
    session.stop().await;
    Ok(())
}
