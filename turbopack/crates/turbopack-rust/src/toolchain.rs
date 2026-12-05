//! Locating and probing the Rust toolchain, and the environment cargo runs in.
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use bincode::{Decode, Encode};
use tokio_util::sync::CancellationToken;
use turbo_rcstr::RcStr;

use crate::process::{self, Command};

/// The toolchain builds run with. Probed once per session and part of task identity, so a
/// different toolchain re-keys every build instead of reusing output from the old one.
#[turbo_tasks::task_input]
#[derive(Clone, Debug, Hash, PartialEq, Eq, Encode, Decode)]
pub struct CargoToolchain {
    /// Absolute path of the cargo executable. Not resolved through symlinks: a rustup shim is a
    /// link to `rustup`, which only acts as cargo when invoked under that name.
    pub cargo: RcStr,
    /// First line of `cargo -V`.
    pub cargo_version: RcStr,
    /// Output of `rustc -vV`.
    pub rustc_verbose_version: RcStr,
    /// The host target triple, from `rustc -vV`.
    pub host: RcStr,
}

/// The only environment variables cargo inherits. Anything else (for example `RUSTFLAGS`,
/// `CARGO_BUILD_TARGET` or `CARGO_TARGET_DIR`) would change what a build produces without being
/// part of its identity.
const ENVIRONMENT: &[&str] = &[
    "PATH",
    "HOME",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
    // Platform temporary directories.
    "TMPDIR",
    "TEMP",
    "TMP",
    // Windows cannot start most programs without it.
    "SystemRoot",
];

/// Snapshot of the allowed variables that are set and valid UTF-8.
pub(crate) fn environment() -> BTreeMap<RcStr, RcStr> {
    ENVIRONMENT
        .iter()
        .filter_map(|name| {
            let value = std::env::var(name).ok()?;
            Some((RcStr::from(*name), RcStr::from(value)))
        })
        .collect()
}

fn find_on_path(name: &str, path: Option<&str>) -> Option<PathBuf> {
    let name = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(path?)
        .map(|directory| directory.join(&name))
        .find(|candidate| candidate.is_file())
}

/// Run a tool in the sanitised environment and return its stdout.
pub(crate) async fn run(
    program: &Path,
    args: &[&str],
    environment: &BTreeMap<RcStr, RcStr>,
) -> Result<String> {
    let mut command = Command::new(program);
    command
        .env_clear()
        .envs(environment.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .args(args);
    let output = process::output(command, &CancellationToken::new()).await?;
    ensure!(
        output.status.success(),
        "`{} {}` failed: {}",
        program.display(),
        args.join(" "),
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(String::from_utf8(output.stdout)?)
}

/// The toolchain and the environment its builds use.
///
/// A rustup shim chooses the toolchain from the directory it runs in, and probing happens in the
/// process's directory while builds run in the generated crate's. So the probed toolchain is
/// pinned with `RUSTUP_TOOLCHAIN`: builds then use exactly what was probed, wherever the crate is.
pub(crate) async fn probe(
    cargo: Option<&Path>,
) -> Result<(CargoToolchain, BTreeMap<RcStr, RcStr>)> {
    let mut environment = environment();
    let path = environment.get("PATH").map(|path| path.as_str());
    let cargo = match cargo {
        Some(cargo) if cargo.components().count() > 1 || cargo.is_absolute() => {
            std::path::absolute(cargo)?
        }
        named => {
            let name = named.map_or(OsStr::new("cargo"), Path::as_os_str);
            find_on_path(&name.to_string_lossy(), path)
                .context("cargo not found on PATH; install a Rust toolchain or pass its path")?
        }
    };
    // `rustc` lives beside `cargo` in a toolchain and behind the same shim directory otherwise.
    let sibling = cargo.with_file_name(format!("rustc{}", std::env::consts::EXE_SUFFIX));
    let rustc = if sibling.is_file() {
        sibling
    } else {
        find_on_path("rustc", path).context("rustc not found beside cargo or on PATH")?
    };

    let cargo_version = run(&cargo, &["-V"], &environment).await?;
    let rustc_verbose_version = run(&rustc, &["-vV"], &environment).await?;
    let host = rustc_verbose_version
        .lines()
        .find_map(|line| line.strip_prefix("host: "))
        .context("rustc did not report its host target")?;
    let sysroot = run(&rustc, &["--print", "sysroot"], &environment).await?;
    let sysroot = Path::new(sysroot.trim());
    if let (Some(name), Some(toolchains)) = (sysroot.file_name(), sysroot.parent())
        && toolchains.file_name() == Some(OsStr::new("toolchains"))
    {
        environment.insert(
            "RUSTUP_TOOLCHAIN".into(),
            name.to_str().context("non-UTF8 toolchain name")?.into(),
        );
    }
    let toolchain = CargoToolchain {
        cargo: cargo.to_str().context("non-UTF8 cargo path")?.into(),
        cargo_version: cargo_version
            .lines()
            .next()
            .unwrap_or_default()
            .trim()
            .into(),
        rustc_verbose_version: rustc_verbose_version.trim().into(),
        host: host.trim().into(),
    };
    Ok((toolchain, environment))
}
