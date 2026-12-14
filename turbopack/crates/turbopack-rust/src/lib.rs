#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

//! Compiles a generated cargo crate into an executable inside Turbo Tasks.
//!
//! The caller supplies the crate's files; cargo owns dependency resolution and compilation.
//! Turbopack records the user sources cargo reports and validates them around the compiler run,
//! so editing one invalidates the build.
mod depinfo;
mod diagnostics;
mod generated;
mod inputs;
mod paths;
mod process;
mod toolchain;

use std::{
    collections::BTreeMap,
    future::Future,
    path::{Path, PathBuf},
    sync::{
        LazyLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::SystemTime,
};

use anyhow::{Context, Result, bail, ensure};
use bincode::{Decode, Encode};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    Invalidator, NonLocalValue, ResolvedVc, TransientInstance, Vc, get_invalidator, turbo_tasks,
};
use turbo_tasks_fs::{File, FileContent, FileSystemPath, Permissions};

use crate::{
    inputs::{Inputs, Tracker},
    process::Command,
};
pub use crate::{paths::paths_refer_to_same_file, toolchain::CargoToolchain};

#[derive(Debug)]
pub struct Cancellation {
    token: CancellationToken,
    builds: AtomicUsize,
}
// Session cancellation and counters contain no task values or references.
unsafe impl NonLocalValue for Cancellation {}

fn fresh_cancellation() -> TransientInstance<Cancellation> {
    TransientInstance::new(Cancellation {
        token: CancellationToken::new(),
        builds: AtomicUsize::new(0),
    })
}

/// The toolchain, its environment and the session's lifecycle. Build it once with
/// [`CargoBuildContext::host`] and reuse it for every build in the session.
#[turbo_tasks::task_input]
#[derive(Clone, Debug, Hash, PartialEq, Eq, Encode, Decode)]
pub struct CargoBuildContext {
    pub toolchain: CargoToolchain,
    /// The only environment cargo runs with: an allowlist captured when the context was probed.
    environment: BTreeMap<RcStr, RcStr>,
    #[bincode(skip, default = "fresh_cancellation")]
    cancellation: TransientInstance<Cancellation>,
}

impl CargoBuildContext {
    /// Probe the toolchain: `cargo` is a path, a bare name looked up on `PATH`, or `None` for
    /// `cargo` on `PATH`. Fails when the toolchain is missing or does not answer `-V` and `-vV`.
    pub async fn host(cargo: Option<&Path>) -> Result<Self> {
        let (toolchain, environment) = toolchain::probe(cargo).await?;
        Ok(Self {
            toolchain,
            environment,
            cancellation: fresh_cancellation(),
        })
    }

    /// Stop the session: running builds are killed, queued ones never start, and the context
    /// cannot be used for another session.
    pub fn cancel(&self) {
        self.cancellation.token.cancel();
    }
    pub async fn cancelled(&self) {
        self.cancellation.token.cancelled().await;
    }
    pub fn is_cancelled(&self) -> bool {
        self.cancellation.token.is_cancelled()
    }

    /// How many times cargo has been started for builds in this session.
    pub fn builds(&self) -> usize {
        self.cancellation.builds.load(Ordering::Relaxed)
    }

    fn command(&self) -> Command {
        let mut command = Command::new(self.toolchain.cargo.as_str());
        command.env_clear().envs(
            self.environment
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str())),
        );
        command
    }
}

/// At most two cargo builds run at once, however many contexts and crates are in flight.
static CARGO_ACTIONS: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(2));

/// The cargo profile a build uses. It is an argument of every build, so it is part of the
/// build's task identity: a build in one profile is never answered with the other's executable.
#[turbo_tasks::task_input]
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq, Encode, Decode)]
pub enum CargoProfile {
    /// `cargo build`: fast to compile, not optimised. Output goes to `target/debug`.
    Dev,
    /// `cargo build --release`: optimised, slower to compile. Output goes to `target/release`.
    Release,
}

impl CargoProfile {
    /// The `cargo build` flags that select the profile.
    fn args(self) -> &'static [&'static str] {
        match self {
            CargoProfile::Dev => &[],
            CargoProfile::Release => &["--release"],
        }
    }

    /// The directory below `target` that cargo writes the profile's output to.
    fn directory(self) -> &'static str {
        match self {
            CargoProfile::Dev => "debug",
            CargoProfile::Release => "release",
        }
    }
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub enum CargoBuildOutcome {
    /// The executable, with its permissions.
    Success(ResolvedVc<FileContent>),
    /// The rendered compiler diagnostics, or cargo's own message when it failed before compiling.
    Failed(RcStr),
    /// An input changed while cargo ran. [`read_with_validated_inputs`] reads again.
    Retry,
    /// The context was cancelled.
    Cancelled,
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub struct CargoBundleResult {
    pub outcome: CargoBuildOutcome,
    inputs: Inputs,
    context: CargoBuildContext,
    /// Re-runs the build that produced this result.
    invalidator: Option<Invalidator>,
}

impl CargoBundleResult {
    /// Whether `path` is a user source this build consumed. Check it before writing output, so
    /// output never overwrites an input.
    pub fn is_input(&self, path: &Path) -> Result<bool> {
        self.inputs.contains_input(path)
    }

    pub async fn is_current(&self) -> Result<bool> {
        self.inputs.is_current().await
    }

    /// Live publication-boundary check against the OS. When an input moved on, the build is
    /// invalidated so the caller's following read compiles again. Run it outside a memoized task.
    pub async fn validate(&self) -> Result<bool> {
        if !self.context.is_cancelled() && self.is_current().await? {
            return Ok(true);
        }
        if let Some(invalidator) = self.invalidator {
            invalidator.invalidate(&*turbo_tasks());
        }
        Ok(false)
    }
}

/// Read a consumer's operation and validate the build's inputs before accepting the result.
///
/// `read` must perform a strongly consistent graph read on every attempt. It may also apply the
/// consumer's publication effects. Keep this call outside memoized tasks when accepting cached
/// output in a new request. `get_build` returns `None` for results without a cargo build, which
/// are accepted immediately.
pub async fn read_with_validated_inputs<T, F: Future<Output = Result<T>>>(
    mut read: impl FnMut() -> F,
    get_build: impl Fn(&T) -> Option<&CargoBundleResult>,
) -> Result<T> {
    const MAX_INPUT_READS: usize = 8;
    for _ in 0..MAX_INPUT_READS {
        let value = read().await?;
        let Some(build) = get_build(&value) else {
            return Ok(value);
        };
        if matches!(build.outcome, CargoBuildOutcome::Cancelled) {
            return Ok(value);
        }
        ensure!(!build.context.is_cancelled(), "cargo build cancelled");
        if build.validate().await? && !matches!(build.outcome, CargoBuildOutcome::Retry) {
            return Ok(value);
        }
    }
    bail!("cargo inputs changed repeatedly during compilation; retry the operation")
}

/// A [`CargoBuildContext`] that persistent tasks can depend on.
///
/// A task whose arguments include the context is transient, and a persistent task cannot call a
/// transient one. A persistent consumer instead passes this value, whose identity is only the
/// toolchain and the owner's scope. Keep it resident, so restoring other task data cannot
/// replace the lifecycle state of an active session, and retain `context` to cancel it.
#[turbo_tasks::value(evict = "never")]
pub struct CargoBuildSession {
    pub context: CargoBuildContext,
}

impl CargoBuildSession {
    /// The session for the toolchain `probed` describes. `scope` must name the lifecycle owner
    /// consistently across restarts, so owners that shut down separately do not share a session.
    /// The caller retains the returned value's context for cancellation, not `probed`.
    pub fn persistent(scope: RcStr, probed: &CargoBuildContext) -> Vc<Self> {
        persistent_session(scope, probed.toolchain.clone(), probed.environment.clone())
    }
}

#[turbo_tasks::function]
fn persistent_session(
    scope: RcStr,
    toolchain: CargoToolchain,
    environment: BTreeMap<RcStr, RcStr>,
) -> Vc<CargoBuildSession> {
    // The scope is part of the task key although the session does not use it.
    let _ = scope;
    CargoBuildSession {
        context: CargoBuildContext {
            toolchain,
            environment,
            cancellation: fresh_cancellation(),
        },
    }
    .cell()
}

/// Compile the generated crate into one executable.
///
/// - `project_root` is the tracked filesystem the user's sources live in. Every source cargo
///   reports under it becomes an input, together with the listing of its directory.
/// - `sources` are the user files the generated crate is known to include, on `project_root`'s
///   filesystem. They are tracked before cargo runs, so a build that fails before cargo reports
///   anything still re-runs when one is fixed.
/// - `crate_dir` is an absolute directory that receives the generated crate and cargo's target
///   directory. The caller owns it and keeps it outside source tracking.
/// - `generated` maps crate-relative paths (`Cargo.toml`, `src/main.rs`) to their text. Files are
///   written only when their text changed, so cargo rebuilds incrementally.
/// - `bin_name` names the binary to build.
/// - `profile` selects cargo's dev or release profile. Both can build the same `crate_dir`: cargo
///   keeps each profile's output in its own directory below `target`.
///
/// This entry point is transient, because the context is. Persistent consumers call
/// [`cargo_bundle_in_session`].
#[turbo_tasks::function(operation, root)]
pub async fn cargo_bundle(
    project_root: FileSystemPath,
    sources: Vec<FileSystemPath>,
    crate_dir: RcStr,
    generated: BTreeMap<RcStr, RcStr>,
    bin_name: RcStr,
    profile: CargoProfile,
    context: CargoBuildContext,
) -> Result<Vc<CargoBundleResult>> {
    bundle(
        project_root,
        sources,
        crate_dir,
        generated,
        bin_name,
        profile,
        context,
    )
    .await
}

/// [`cargo_bundle`] for persistent consumers: the same build, with the context taken from a
/// [`CargoBuildSession`]. Reading a fresh session in a new process re-runs the build.
#[turbo_tasks::function]
pub async fn cargo_bundle_in_session(
    project_root: FileSystemPath,
    sources: Vec<FileSystemPath>,
    crate_dir: RcStr,
    generated: BTreeMap<RcStr, RcStr>,
    bin_name: RcStr,
    profile: CargoProfile,
    session: Vc<CargoBuildSession>,
) -> Result<Vc<CargoBundleResult>> {
    let context = session.await?.context.clone();
    bundle(
        project_root,
        sources,
        crate_dir,
        generated,
        bin_name,
        profile,
        context,
    )
    .await
}

async fn bundle(
    project_root: FileSystemPath,
    sources: Vec<FileSystemPath>,
    crate_dir: RcStr,
    generated: BTreeMap<RcStr, RcStr>,
    bin_name: RcStr,
    profile: CargoProfile,
    context: CargoBuildContext,
) -> Result<Vc<CargoBundleResult>> {
    let invalidator = get_invalidator();
    let result = |outcome, inputs| {
        CargoBundleResult {
            outcome,
            inputs,
            context: context.clone(),
            invalidator,
        }
        .cell()
    };
    let _permit = tokio::select! {
        permit = CARGO_ACTIONS.acquire() => permit?,
        _ = context.cancellation.token.cancelled() => {
            return Ok(result(CargoBuildOutcome::Cancelled, Inputs::default()));
        },
    };

    let crate_dir = Path::new(crate_dir.as_str());
    generated::sync(crate_dir, &generated)?;
    let mut tracker = Tracker::new(&project_root, crate_dir)?;
    // Known inputs are registered and stamped before cargo runs, so an edit during the run is
    // seen even for a build that fails before reporting anything.
    for source in sources {
        tracker.source(source).await?;
    }

    context.cancellation.builds.fetch_add(1, Ordering::Relaxed);
    tracker.start(SystemTime::now().duration_since(SystemTime::UNIX_EPOCH)?);
    let mut command = context.command();
    command
        .current_dir(crate_dir)
        .env("CARGO_TARGET_DIR", crate_dir.join("target"))
        .args([
            "build",
            "--offline",
            "--message-format=json",
            "--color=never",
        ])
        .args(profile.args())
        .arg("--bin")
        .arg(bin_name.as_str());
    let output = match process::output(command, &context.cancellation.token).await {
        Err(_) if context.is_cancelled() => {
            return Ok(result(CargoBuildOutcome::Cancelled, tracker.inputs));
        }
        // Compiler subprocess errors become failed outcomes, so a watching consumer recovers
        // after the user fixes something.
        Err(error) => {
            return Ok(result(
                CargoBuildOutcome::Failed(format!("{error:#}").into()),
                tracker.inputs,
            ));
        }
        Ok(output) => output,
    };
    let report = diagnostics::parse(&output.stdout, &bin_name);

    // Cargo lists every source rustc read in the binary's dep-info. After a failed build this is
    // the previous build's list or missing, which `sources` covers.
    let dep_info = report
        .executable
        .as_deref()
        .and_then(Path::parent)
        .map_or_else(
            || crate_dir.join("target").join(profile.directory()),
            Path::to_path_buf,
        )
        .join(format!("{bin_name}.d"));
    let listed = match std::fs::read_to_string(&dep_info) {
        Ok(text) => depinfo::parse(&text),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !output.status.success() => {
            Vec::new()
        }
        Err(error) => {
            return Err(error).with_context(|| format!("reading {}", dep_info.display()));
        }
    };
    // Relative paths are relative to the directory cargo ran in.
    let discovered = listed
        .into_iter()
        .map(|source| crate_dir.join(source))
        .chain(report.manifests.iter().cloned());
    for source in discovered {
        if let Some(source) = tracker.locate(&source).await? {
            tracker.source(source).await?;
        }
    }

    if tracker.changed_during_build || !tracker.inputs.is_current().await? {
        // Cargo may have read an older version of an input. Run again.
        if let Some(invalidator) = invalidator {
            invalidator.invalidate(&*turbo_tasks());
        }
        return Ok(result(CargoBuildOutcome::Retry, tracker.inputs));
    }
    if !output.status.success() {
        return Ok(result(
            CargoBuildOutcome::Failed(diagnostics::failure_message(&report, &output).into()),
            tracker.inputs,
        ));
    }
    let executable: PathBuf = report
        .executable
        .with_context(|| format!("cargo did not report an executable for `{bin_name}`"))?;
    let file = File::from(
        std::fs::read(&executable).with_context(|| format!("reading {}", executable.display()))?,
    )
    .with_permissions(Permissions::Executable);
    let file = FileContent::Content(file).resolved_cell();
    Ok(result(CargoBuildOutcome::Success(file), tracker.inputs))
}
