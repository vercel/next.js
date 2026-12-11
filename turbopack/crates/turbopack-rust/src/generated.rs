//! Materializes the generated crate in the caller's directory.
//!
//! Cargo decides what to rebuild from file modification times, so a file is only written when
//! its bytes differ: rewriting identical text would invalidate every build that follows.
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    io,
    path::{Component, Path},
};

use anyhow::{Context, Result, ensure};
use turbo_rcstr::RcStr;

/// Names the files written by the previous run, so ones that left the map can be removed.
const MANIFEST: &str = ".turbopack-generated-files.json";
/// Cargo's output directory. It is never generated content.
const TARGET_DIR: &str = "target";

fn validate(path: &str) -> Result<()> {
    let path = Path::new(path);
    let first = path.components().next();
    ensure!(
        first.is_some()
            && path
                .components()
                .all(|component| matches!(component, Component::Normal(_))),
        "generated file path must be relative and stay inside the crate: {}",
        path.display()
    );
    ensure!(
        first != Some(Component::Normal(OsStr::new(TARGET_DIR))) && path != Path::new(MANIFEST),
        "generated file path is reserved: {}",
        path.display()
    );
    Ok(())
}

fn write_if_changed(path: &Path, text: &str) -> Result<()> {
    if std::fs::read(path).is_ok_and(|existing| existing == text.as_bytes()) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating directory {}", parent.display()))?;
    }
    std::fs::write(path, text).with_context(|| format!("writing {}", path.display()))
}

/// Make `crate_dir` hold exactly `files` (plus cargo's own output): write what changed and remove
/// what an earlier call wrote that is no longer listed.
pub(crate) fn sync(crate_dir: &Path, files: &BTreeMap<RcStr, RcStr>) -> Result<()> {
    for path in files.keys() {
        validate(path)?;
    }
    std::fs::create_dir_all(crate_dir)
        .with_context(|| format!("creating {}", crate_dir.display()))?;
    let manifest = crate_dir.join(MANIFEST);
    // A missing or unreadable record only means nothing is known to be stale.
    let previous: BTreeSet<String> = std::fs::read(&manifest)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    for (path, text) in files {
        write_if_changed(&crate_dir.join(path.as_str()), text)?;
    }
    for stale in &previous {
        if files.contains_key(stale.as_str()) || validate(stale).is_err() {
            continue;
        }
        let mut path = crate_dir.join(stale);
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error).with_context(|| format!("removing {}", path.display()));
            }
        }
        // Drop directories the removed file leaves empty. `remove_dir` refuses non-empty ones.
        while path.pop() && path != crate_dir && std::fs::remove_dir(&path).is_ok() {}
    }
    let current: BTreeSet<&str> = files.keys().map(|path| path.as_str()).collect();
    write_if_changed(&manifest, &serde_json::to_string(&current)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(entries: &[(&str, &str)]) -> BTreeMap<RcStr, RcStr> {
        entries
            .iter()
            .map(|(path, text)| (RcStr::from(*path), RcStr::from(*text)))
            .collect()
    }

    #[test]
    fn removes_files_that_left_the_map_and_keeps_the_rest() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        sync(
            dir,
            &files(&[
                ("Cargo.toml", "a"),
                ("src/main.rs", "b"),
                ("src/x/y.rs", "c"),
            ]),
        )?;
        // Cargo's own output and unrelated files are not generated content.
        std::fs::create_dir_all(dir.join("target/debug"))?;
        std::fs::write(dir.join("Cargo.lock"), "lock")?;
        sync(dir, &files(&[("Cargo.toml", "a"), ("src/main.rs", "b2")]))?;
        assert_eq!(std::fs::read_to_string(dir.join("src/main.rs"))?, "b2");
        assert!(!dir.join("src/x").exists(), "emptied directory is pruned");
        assert!(dir.join("target/debug").exists());
        assert!(dir.join("Cargo.lock").exists());
        Ok(())
    }

    #[test]
    fn leaves_unchanged_files_untouched() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let map = files(&[("Cargo.toml", "a")]);
        sync(temp.path(), &map)?;
        let modified = std::fs::metadata(temp.path().join("Cargo.toml"))?.modified()?;
        std::thread::sleep(std::time::Duration::from_millis(20));
        sync(temp.path(), &map)?;
        assert_eq!(
            std::fs::metadata(temp.path().join("Cargo.toml"))?.modified()?,
            modified
        );
        Ok(())
    }

    #[test]
    fn rejects_paths_that_escape_or_collide() {
        let temp = tempfile::tempdir().unwrap();
        for path in ["../x", "/abs", "a/../../x", "", "target/x", MANIFEST] {
            assert!(
                sync(temp.path(), &files(&[(path, "")])).is_err(),
                "{path:?} should be rejected"
            );
        }
    }
}
