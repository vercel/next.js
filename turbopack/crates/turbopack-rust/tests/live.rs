#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

//! Live tests: a real cargo compiles a generated crate under a real Turbo Tasks session, and the
//! produced executables run.
//!
//! The fixture project (`tests/fixture`) holds the "user" sources: a `route.rs` that pulls in a
//! sibling with `mod helper;`, and a path dependency `sdk`. A second dependency lives outside the
//! project root. The generated crate sits in its own directory, like the caller-owned one.

use std::{
    collections::BTreeMap,
    fmt,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicUsize},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{InvalidationReason, ResolvedVc, TurboTasks, Vc};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{DiskFileSystem, File, FileContent, FileSystemPath, Permissions};
use turbopack_rust::{
    CargoBuildContext, CargoBuildOutcome, CargoBuildSession, CargoBundleResult, CargoProfile,
    cargo_bundle, cargo_bundle_in_session, read_with_validated_inputs,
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

/// A filesystem event for one path, as a watcher would deliver it.
#[derive(Clone, PartialEq, Eq, Hash)]
struct Event(String);
impl fmt::Display for Event {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} changed", self.0)
    }
}
impl InvalidationReason for Event {}

/// A path spelled with forward slashes, which Rust string literals and TOML accept on every
/// platform, unlike backslashes.
fn slashed(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[turbo_tasks::function(operation, root)]
fn project_filesystem(path: RcStr) -> Vc<DiskFileSystem> {
    DiskFileSystem::new(rcstr!("project"), Vc::cell(path))
}

/// What a persistent consumer, like an endpoint, calls: a task that is not transient. A
/// transient entry point could not be called from one. The operation is the test's root.
#[turbo_tasks::function(operation, root)]
fn persistent_build(
    project_root: FileSystemPath,
    sources: Vec<FileSystemPath>,
    crate_dir: RcStr,
    generated: BTreeMap<RcStr, RcStr>,
    profile: CargoProfile,
    probed: CargoBuildContext,
) -> Vc<CargoBundleResult> {
    persistent_build_in(
        project_root,
        sources,
        crate_dir,
        generated,
        profile,
        CargoBuildSession::persistent(rcstr!("live-test"), &probed),
    )
}

#[turbo_tasks::function]
fn persistent_build_in(
    project_root: FileSystemPath,
    sources: Vec<FileSystemPath>,
    crate_dir: RcStr,
    generated: BTreeMap<RcStr, RcStr>,
    profile: CargoProfile,
    session: Vc<CargoBuildSession>,
) -> Vc<CargoBundleResult> {
    cargo_bundle_in_session(
        project_root,
        sources,
        crate_dir,
        generated,
        rcstr!("worker"),
        profile,
        session,
    )
}

async fn read_outcome(result: &CargoBundleResult) -> Result<Built> {
    Ok(match &result.outcome {
        CargoBuildOutcome::Success(file) => {
            let FileContent::Content(file) = &*file.await? else {
                bail!("missing executable");
            };
            ensure!(
                file.meta()
                    == File::from(Vec::<u8>::new())
                        .with_permissions(Permissions::Executable)
                        .meta(),
                "the executable must carry executable permissions"
            );
            let mut bytes = Vec::new();
            file.read().read_to_end(&mut bytes)?;
            Built::Success(bytes)
        }
        CargoBuildOutcome::Failed(message) => Built::Failed(message.to_string()),
        CargoBuildOutcome::Retry => bail!("inputs changed during the build"),
        CargoBuildOutcome::Cancelled => Built::Cancelled,
    })
}

enum Built {
    Success(Vec<u8>),
    Failed(String),
    Cancelled,
}

impl Built {
    fn success(self) -> Vec<u8> {
        match self {
            Built::Success(bytes) => bytes,
            Built::Failed(message) => panic!("build failed:\n{message}"),
            Built::Cancelled => panic!("build cancelled"),
        }
    }
    fn failed(self) -> String {
        match self {
            Built::Failed(message) => message,
            Built::Success(_) => panic!("build unexpectedly succeeded"),
            Built::Cancelled => panic!("build cancelled"),
        }
    }
}

struct Session {
    temp: tempfile::TempDir,
    /// The tracked project root, canonical.
    project: PathBuf,
    /// A dependency outside the project root.
    outside: PathBuf,
    /// Where the generated crate and its target directory live.
    crate_dir: PathBuf,
    tt: Arc<TurboTasks<TurboTasksBackend>>,
    fs: ResolvedVc<DiskFileSystem>,
    context: CargoBuildContext,
    binaries: AtomicUsize,
}

impl Session {
    async fn new() -> Result<Self> {
        Self::with_crate_dir(false).await
    }

    /// `nested` puts the crate directory inside the tracked project, as a caller that keeps its
    /// output beside the sources would.
    async fn with_crate_dir(nested: bool) -> Result<Self> {
        let temp = tempfile::tempdir()?;
        let root = std::fs::canonicalize(temp.path())?;
        let project = root.join("project");
        copy_tree(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixture"),
            &project,
        )?;
        let outside = root.join("outside");
        std::fs::create_dir_all(outside.join("src"))?;
        std::fs::write(
            outside.join("Cargo.toml"),
            "[package]\nname = \"outside\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
        )?;
        std::fs::write(
            outside.join("src/lib.rs"),
            "pub fn tag() -> &'static str {\n    \"outside-v1\"\n}\n",
        )?;
        let tool = std::env::var_os("TURBOPACK_CARGO");
        let context = CargoBuildContext::host(tool.as_deref().map(Path::new)).await?;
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
            .run_once(async move {
                project_filesystem(path)
                    .resolve()
                    .strongly_consistent()
                    .await
            })
            .await?;
        Ok(Self {
            crate_dir: if nested {
                project.join(".generated/worker")
            } else {
                root.join("crate")
            },
            temp,
            project,
            outside,
            tt,
            fs,
            context,
            binaries: AtomicUsize::new(0),
        })
    }

    fn project_path(&self, path: &str) -> FileSystemPath {
        FileSystemPath {
            fs: ResolvedVc::upcast(self.fs),
            path: path.into(),
        }
    }

    /// The generated crate: a manifest with two path dependencies and a `main.rs` that pulls the
    /// user's `route.rs` in with `#[path]`.
    fn crate_files(&self) -> BTreeMap<RcStr, RcStr> {
        let project = slashed(&self.project);
        let outside = slashed(&self.outside);
        BTreeMap::from([
            (
                rcstr!("Cargo.toml"),
                format!(
                    "[package]\nname = \"worker\"\nversion = \"0.1.0\"\nedition = \
                     \"2021\"\n\n[dependencies]\nsdk = {{ path = \"{project}/sdk\" }}\noutside = \
                     {{ path = \"{outside}\" }}\n\n[workspace]\n"
                )
                .into(),
            ),
            (
                rcstr!("src/main.rs"),
                format!(
                    "#[path = \"{project}/app/route.rs\"]\nmod route_0;\n\nfn main() {{\n    \
                     println!(\"{{}}|{{}}\", route_0::message(), outside::tag());\n}}\n"
                )
                .into(),
            ),
        ])
    }

    async fn fetch(&self) -> Result<Built> {
        self.fetch_with(self.crate_files()).await
    }

    async fn fetch_with(&self, generated: BTreeMap<RcStr, RcStr>) -> Result<Built> {
        self.fetch_profile(CargoProfile::Dev, generated).await
    }

    async fn fetch_profile(
        &self,
        profile: CargoProfile,
        generated: BTreeMap<RcStr, RcStr>,
    ) -> Result<Built> {
        let root = self.project_path("");
        let sources = vec![self.project_path("app/route.rs")];
        let crate_dir: RcStr = self.crate_dir.to_string_lossy().into_owned().into();
        let context = self.context.clone();
        self.tt
            .run_once(async move {
                let operation = cargo_bundle(
                    root,
                    sources,
                    crate_dir,
                    generated,
                    rcstr!("worker"),
                    profile,
                    context,
                );
                let result = read_with_validated_inputs(
                    || operation.read_strongly_consistent(),
                    |value| Some(&**value),
                )
                .await?;
                read_outcome(&result).await
            })
            .await
    }

    /// The same build as a persistent consumer makes it: through a resident session, from a
    /// task that is not transient.
    async fn fetch_in_session(&self) -> Result<Built> {
        let root = self.project_path("");
        let sources = vec![self.project_path("app/route.rs")];
        let crate_dir: RcStr = self.crate_dir.to_string_lossy().into_owned().into();
        let generated = self.crate_files();
        let probed = self.context.clone();
        self.tt
            .run_once(async move {
                let operation = persistent_build(
                    root,
                    sources,
                    crate_dir,
                    generated,
                    CargoProfile::Dev,
                    probed,
                );
                let result = read_with_validated_inputs(
                    || operation.read_strongly_consistent(),
                    |value| Some(&**value),
                )
                .await?;
                read_outcome(&result).await
            })
            .await
    }

    /// Which of `paths` the (already computed) build tracks as inputs.
    async fn tracked(&self, paths: &[PathBuf]) -> Result<Vec<bool>> {
        self.tracked_in(CargoProfile::Dev, self.crate_files(), paths)
            .await
    }

    async fn tracked_in(
        &self,
        profile: CargoProfile,
        generated: BTreeMap<RcStr, RcStr>,
        paths: &[PathBuf],
    ) -> Result<Vec<bool>> {
        let root = self.project_path("");
        let sources = vec![self.project_path("app/route.rs")];
        let crate_dir: RcStr = self.crate_dir.to_string_lossy().into_owned().into();
        let context = self.context.clone();
        let paths = paths.to_vec();
        self.tt
            .run_once(async move {
                let operation = cargo_bundle(
                    root,
                    sources,
                    crate_dir,
                    generated,
                    rcstr!("worker"),
                    profile,
                    context,
                );
                let result = operation.read_strongly_consistent().await?;
                paths.iter().map(|path| result.is_input(path)).collect()
            })
            .await
    }

    /// Deliver an event for each path, the way the file watcher would.
    async fn event(&self, paths: &[&str]) -> Result<()> {
        let fs = self.fs;
        let paths: Vec<PathBuf> = paths.iter().map(|path| self.project.join(path)).collect();
        self.tt
            .run_once(async move {
                fs.await?
                    .invalidate_path_and_children_with_reason(paths, |path| {
                        Event(path.display().to_string())
                    });
                Ok(())
            })
            .await
    }

    /// Write a project file and report the change. A short pause first keeps the new modification
    /// time clearly after the previous build's output, so cargo cannot mistake it for unchanged.
    async fn write(&self, path: &str, text: &str) -> Result<()> {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let target = self.project.join(path);
        std::fs::create_dir_all(target.parent().unwrap())?;
        std::fs::write(target, text)?;
        self.event(&[path]).await
    }

    /// Write without reporting, for a state that exists before the first build.
    fn seed(&self, path: &str, text: &str) -> Result<()> {
        std::fs::write(self.project.join(path), text)?;
        Ok(())
    }

    async fn run(&self, bytes: Vec<u8>) -> Result<String> {
        let n = self
            .binaries
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = self
            .temp
            .path()
            .join(format!("program-{n}{}", std::env::consts::EXE_SUFFIX));
        let mut file = std::fs::File::create(&path)?;
        file.write_all(&bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o755))?;
        }
        // Close the writable handle before executing.
        drop(file);
        let deadline = Instant::now() + Duration::from_secs(5);
        let output = loop {
            match tokio::process::Command::new(&path).output().await {
                Ok(output) => break output,
                // A concurrently forked cargo can briefly inherit the writable handle.
                Err(error)
                    if error.kind() == std::io::ErrorKind::ExecutableFileBusy
                        && Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(error) => return Err(error.into()),
            }
        };
        ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(String::from_utf8(output.stdout)?.trim().to_string())
    }

    async fn output(&self) -> Result<String> {
        let bytes = self.fetch().await?.success();
        self.run(bytes).await
    }

    async fn stop(self) {
        self.tt.stop_and_wait().await;
    }
}

const ROUTE_WITH_ERROR: &str =
    "pub fn message() -> String {\n    let n: u32 = \"not a number\";\n    n.to_string()\n}\n";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn success_returns_an_executable_that_runs() -> Result<()> {
    let session = Session::new().await?;
    assert_eq!(session.output().await?, "hello helper-v1|outside-v1");
    assert_eq!(session.context.builds(), 1);
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_persistent_consumer_builds_through_a_resident_session() -> Result<()> {
    let session = Session::new().await?;
    let built = session.fetch_in_session().await?.success();
    assert_eq!(session.run(built).await?, "hello helper-v1|outside-v1");

    session
        .write(
            "app/route.rs",
            "mod helper;\n\npub fn message() -> String {\n    format!(\"edited {} {}\", \
             sdk::greeting(), helper::name())\n}\n",
        )
        .await?;
    let built = session.fetch_in_session().await?.success();
    assert_eq!(
        session.run(built).await?,
        "edited hello helper-v1|outside-v1"
    );
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_compile_error_is_a_failed_outcome_naming_the_user_file() -> Result<()> {
    let session = Session::new().await?;
    session.seed("app/route.rs", ROUTE_WITH_ERROR)?;
    let message = session.fetch().await?.failed();
    let route = session.project.join("app/route.rs");
    assert!(
        message.contains(&format!("{}:2", route.display())),
        "the diagnostic must point at the user's file:\n{message}"
    );
    assert!(message.contains("mismatched types"), "{message}");
    assert!(
        !message.contains("\"reason\""),
        "the message is rendered text, not JSON:\n{message}"
    );
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn editing_a_source_produces_a_new_binary() -> Result<()> {
    let session = Session::new().await?;
    assert_eq!(session.output().await?, "hello helper-v1|outside-v1");
    session
        .write(
            "app/route.rs",
            "mod helper;\n\npub fn message() -> String {\n    format!(\"edited {} {}\", \
             sdk::greeting(), helper::name())\n}\n",
        )
        .await?;
    assert_eq!(session.output().await?, "edited hello helper-v1|outside-v1");
    assert_eq!(session.context.builds(), 2);
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_module_sibling_and_a_path_dependency_are_tracked() -> Result<()> {
    let session = Session::new().await?;
    assert_eq!(session.output().await?, "hello helper-v1|outside-v1");
    let tracked = session
        .tracked(&[
            session.project.join("app/route.rs"),
            session.project.join("app/helper.rs"),
            session.project.join("sdk/src/lib.rs"),
            session.project.join("sdk/Cargo.toml"),
            // Not user inputs: outside the project root, and generated.
            session.outside.join("src/lib.rs"),
            session.crate_dir.join("src/main.rs"),
        ])
        .await?;
    assert_eq!(tracked, [true, true, true, true, false, false]);
    assert_eq!(session.context.builds(), 1, "tracked() must not rebuild");

    // An event for the sibling alone rebuilds.
    session
        .write(
            "app/helper.rs",
            "pub fn name() -> &'static str {\n    \"helper-v2\"\n}\n",
        )
        .await?;
    assert_eq!(session.output().await?, "hello helper-v2|outside-v1");
    assert_eq!(session.context.builds(), 2);

    // So does an event for the dependency.
    session
        .write(
            "sdk/src/lib.rs",
            "pub fn greeting() -> &'static str {\n    \"hi\"\n}\n",
        )
        .await?;
    assert_eq!(session.output().await?, "hi helper-v2|outside-v1");
    assert_eq!(session.context.builds(), 3);

    // An event nowhere near the inputs does not.
    session.write("docs/readme.txt", "unrelated").await?;
    assert_eq!(session.output().await?, "hi helper-v2|outside-v1");
    assert_eq!(session.context.builds(), 3);
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_crate_directory_inside_the_project_is_generated_content_not_input() -> Result<()> {
    let session = Session::with_crate_dir(true).await?;
    assert_eq!(session.output().await?, "hello helper-v1|outside-v1");
    let tracked = session
        .tracked(&[
            session.project.join("app/route.rs"),
            session.crate_dir.join("src/main.rs"),
            session.crate_dir.join("Cargo.toml"),
        ])
        .await?;
    assert_eq!(tracked, [true, false, false]);
    // Events for the generated files, and the generated files themselves, do not rebuild.
    session.event(&[".generated/worker/src/main.rs"]).await?;
    assert_eq!(session.output().await?, "hello helper-v1|outside-v1");
    assert_eq!(session.context.builds(), 1);
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_sibling_invalidates() -> Result<()> {
    let session = Session::new().await?;
    // `mod extra;` has no file yet, so the first build fails before cargo reports any input
    // beyond the declared source.
    session.seed(
        "app/route.rs",
        "mod extra;\n\npub fn message() -> String {\n    extra::value().to_string()\n}\n",
    )?;
    let message = session.fetch().await?.failed();
    assert!(message.contains("extra"), "{message}");
    session
        .write(
            "app/extra.rs",
            "pub fn value() -> &'static str {\n    \"extra-v1\"\n}\n",
        )
        .await?;
    assert_eq!(session.output().await?, "extra-v1|outside-v1");
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fixing_a_source_after_a_failed_first_build_recovers() -> Result<()> {
    let session = Session::new().await?;
    session.seed("app/route.rs", ROUTE_WITH_ERROR)?;
    session.fetch().await?.failed();
    session
        .write(
            "app/route.rs",
            "pub fn message() -> String {\n    \"fixed\".to_string()\n}\n",
        )
        .await?;
    assert_eq!(session.output().await?, "fixed|outside-v1");
    // And it fails again when broken again.
    session.write("app/route.rs", ROUTE_WITH_ERROR).await?;
    session.fetch().await?.failed();
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unchanged_second_read_does_not_run_cargo_again() -> Result<()> {
    let session = Session::new().await?;
    let first = session.fetch().await?.success();
    assert_eq!(session.context.builds(), 1);
    let second = session.fetch().await?.success();
    assert_eq!(session.context.builds(), 1);
    assert!(first == second);
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn changing_the_generated_files_rebuilds() -> Result<()> {
    let session = Session::new().await?;
    assert_eq!(session.output().await?, "hello helper-v1|outside-v1");
    let mut generated = session.crate_files();
    let main = generated.get_mut("src/main.rs").unwrap();
    *main = main.replace("{}|{}", "{}#{}").into();
    let bytes = session.fetch_with(generated).await?.success();
    assert_eq!(session.run(bytes).await?, "hello helper-v1#outside-v1");
    assert_eq!(session.context.builds(), 2);
    session.stop().await;
    Ok(())
}

/// The generated program also reports which profile compiled it: `debug_assertions` is on in
/// cargo's dev profile and off in its release profile.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_release_build_runs_and_tracks_the_same_inputs_as_a_dev_build() -> Result<()> {
    let session = Session::new().await?;
    let mut generated = session.crate_files();
    let main = generated.get_mut("src/main.rs").unwrap();
    *main = main
        .replace(
            "outside::tag());",
            "outside::tag());\n    println!(\"{}\", if cfg!(debug_assertions) { \"dev\" } else { \
             \"release\" });",
        )
        .into();
    let output = |version: &str, profile: &str| format!("hello {version}|outside-v1\n{profile}");

    // Both profiles build the same crate directory, each into its own target subdirectory.
    let dev = session
        .fetch_profile(CargoProfile::Dev, generated.clone())
        .await?
        .success();
    let release = session
        .fetch_profile(CargoProfile::Release, generated.clone())
        .await?
        .success();
    assert_eq!(session.context.builds(), 2);
    assert!(dev != release, "each profile has its own executable");
    assert_eq!(session.run(dev.clone()).await?, output("helper-v1", "dev"));
    assert_eq!(
        session.run(release.clone()).await?,
        output("helper-v1", "release")
    );
    let target = session.crate_dir.join("target");
    let executable = format!("worker{}", std::env::consts::EXE_SUFFIX);
    assert!(target.join("debug").join(&executable).exists());
    assert!(target.join("release").join(&executable).exists());

    // The release build tracks what the dev build does, and asking does not rebuild.
    let paths = [
        session.project.join("app/route.rs"),
        session.project.join("app/helper.rs"),
        session.project.join("sdk/src/lib.rs"),
        session.project.join("sdk/Cargo.toml"),
        session.outside.join("src/lib.rs"),
        session.crate_dir.join("src/main.rs"),
    ];
    let expected = [true, true, true, true, false, false];
    for profile in [CargoProfile::Release, CargoProfile::Dev] {
        assert_eq!(
            session
                .tracked_in(profile, generated.clone(), &paths)
                .await?,
            expected,
            "{profile:?}"
        );
    }
    assert_eq!(session.context.builds(), 2, "tracked() must not rebuild");

    // An edit rebuilds each profile when it is read again, and each answers with its own binary.
    session
        .write(
            "app/helper.rs",
            "pub fn name() -> &'static str {\n    \"helper-v2\"\n}\n",
        )
        .await?;
    let release = session
        .fetch_profile(CargoProfile::Release, generated.clone())
        .await?
        .success();
    assert_eq!(session.run(release).await?, output("helper-v2", "release"));
    let dev = session
        .fetch_profile(CargoProfile::Dev, generated)
        .await?
        .success();
    assert_eq!(session.run(dev).await?, output("helper-v2", "dev"));
    assert_eq!(session.context.builds(), 4);
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cargo_runs_in_a_sanitised_environment() -> Result<()> {
    // A variable outside the allowlist, set in this process: the build must not see it.
    // SAFETY: nothing else in this test binary reads or writes this name.
    unsafe { std::env::set_var("TURBOPACK_RUST_LEAK_CHECK", "set") };
    let session = Session::new().await?;
    let control = session.temp.path().join("control");
    std::fs::create_dir(&control)?;
    let mut generated = session.crate_files();
    generated.insert(
        rcstr!("build.rs"),
        format!(
            "fn main() {{\n    let leaked = \
             std::env::var_os(\"TURBOPACK_RUST_LEAK_CHECK\").is_some();\n    let out = \
             std::env::var(\"OUT_DIR\").unwrap();\n    std::fs::write({:?}, \
             format!(\"{{leaked}}\\n{{out}}\")).unwrap();\n}}\n",
            control.join("env.txt")
        )
        .into(),
    );
    session.fetch_with(generated).await?.success();
    let recorded = std::fs::read_to_string(control.join("env.txt"))?;
    let (leaked, out_dir) = recorded.split_once('\n').context("malformed record")?;
    assert_eq!(
        leaked, "false",
        "a variable outside the allowlist reached cargo"
    );
    assert!(
        Path::new(out_dir).starts_with(session.crate_dir.join("target")),
        "the target directory is inside the crate directory: {out_dir}"
    );
    session.stop().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_toolchain_probe_identifies_cargo_and_rustc() -> Result<()> {
    let session = Session::new().await?;
    let toolchain = &session.context.toolchain;
    assert!(
        toolchain.cargo_version.starts_with("cargo "),
        "{toolchain:?}"
    );
    assert!(
        toolchain
            .rustc_verbose_version
            .contains(&format!("host: {}", toolchain.host)),
        "{toolchain:?}"
    );
    assert!(Path::new(toolchain.cargo.as_str()).is_absolute());
    session.stop().await;
    Ok(())
}

#[cfg(unix)]
fn running(pid: u32) -> bool {
    // Linux keeps an orphaned zombie until init reaps it. It has already terminated.
    #[cfg(target_os = "linux")]
    if std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
        stat.rsplit_once(") ")
            .is_some_and(|(_, fields)| fields.starts_with("Z "))
    }) {
        return false;
    }
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// A build script that never finishes keeps cargo busy until the test releases it, which makes
/// cargo's process tree observable.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancellation_kills_cargo_and_its_children() -> Result<()> {
    let session = Session::new().await?;
    let control = session.temp.path().join("control");
    std::fs::create_dir(&control)?;
    let mut generated = session.crate_files();
    generated.insert(
        rcstr!("build.rs"),
        format!(
            "fn main() {{\n    let control = std::path::Path::new({control:?});\n    \
             std::fs::write(control.join(\"build.pid\"), std::process::id().to_string()).unwrap();\n    \
             std::fs::write(control.join(\"build.ready\"), \"\").unwrap();\n    \
             let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);\n    \
             while !control.join(\"release\").exists() && std::time::Instant::now() < deadline {{\n        \
             std::thread::sleep(std::time::Duration::from_millis(20));\n    }}\n}}\n",
        )
        .into(),
    );
    let context = session.context.clone();
    let driver = async {
        let deadline = Instant::now() + Duration::from_secs(60);
        while !control.join("build.ready").exists() {
            ensure!(
                Instant::now() < deadline,
                "cargo never reached the build script"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let script: u32 = std::fs::read_to_string(control.join("build.pid"))?.parse()?;
        // The build script is cargo's direct child, so its parent is cargo.
        #[cfg(target_os = "linux")]
        let cargo: Option<u32> = {
            let stat = std::fs::read_to_string(format!("/proc/{script}/stat"))?;
            let fields = stat.rsplit_once(") ").context("malformed stat")?.1;
            Some(fields.split(' ').nth(1).context("no ppid")?.parse()?)
        };
        #[cfg(not(target_os = "linux"))]
        let cargo: Option<u32> = None;
        assert!(running(script));
        assert!(cargo.is_none_or(running));
        let cancelled_at = Instant::now();
        context.cancel();
        let deadline = Instant::now() + Duration::from_secs(15);
        while running(script) || cargo.is_some_and(running) {
            ensure!(
                Instant::now() < deadline,
                "cargo's process tree survived cancellation"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Ok(cancelled_at.elapsed())
    };
    let (built, killed_after) = tokio::join!(session.fetch_with(generated), driver);
    assert!(matches!(built?, Built::Cancelled));
    let killed_after = killed_after?;
    assert!(
        killed_after < Duration::from_secs(5),
        "cancellation took {killed_after:?}"
    );
    assert!(
        !control.join("release").exists(),
        "the build script must not have been released"
    );
    session.stop().await;
    Ok(())
}

/// Wall time of the whole call (generate, track, cargo, read dep-info, read the executable) for a
/// cold target directory and for a rebuild after editing a user source. Run alone with
/// `--nocapture` to read the numbers; the assertions are the budgets.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn perf_cold_build_and_rebuild_after_edit() -> Result<()> {
    let session = Session::new().await?;
    let started = Instant::now();
    let first = session.fetch().await?.success();
    let cold = started.elapsed();
    assert_eq!(session.run(first).await?, "hello helper-v1|outside-v1");

    session
        .write(
            "app/helper.rs",
            "pub fn name() -> &'static str {\n    \"helper-v2\"\n}\n",
        )
        .await?;
    let started = Instant::now();
    let second = session.fetch().await?.success();
    let rebuild = started.elapsed();
    assert_eq!(session.run(second).await?, "hello helper-v2|outside-v1");

    println!("PERF cold build: {cold:.3?}");
    println!("PERF rebuild after edit: {rebuild:.3?}");
    assert!(cold < Duration::from_secs(3), "cold build took {cold:?}");
    assert!(
        rebuild < Duration::from_secs(1),
        "rebuild after an edit took {rebuild:?}"
    );
    session.stop().await;
    Ok(())
}
