#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Outputs written early during a build that owns them: the ones that aren't published are removed
//! when the build finishes, and the published ones are kept or verified.

use std::{fs, path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use futures::FutureExt;
use tokio::sync::watch;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    Effects, OperationVc, ResolvedVc, TurboTasks, Vc, read_strongly_consistent_and_apply_effects,
    take_effects,
};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{
    DiskFileSystem, DiskFileSystemMap, File, FileContent, FileSystem, build_write_test_hooks,
};

/// Serializes the tests in this module: the build write hook is process-global.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[turbo_tasks::function(operation, root)]
fn disk(root: RcStr) -> Vc<DiskFileSystem> {
    DiskFileSystem::new_with_options(
        "build".into(),
        Vc::cell(root),
        Vec::new(),
        Default::default(),
        DiskFileSystemMap::empty(),
    )
}

/// Writes `text` to `path` as a generated source map. Each distinct `(path, text, writer)` is a
/// distinct write task.
#[turbo_tasks::function(operation, root)]
async fn write_map(
    fs: ResolvedVc<DiskFileSystem>,
    path: RcStr,
    text: RcStr,
    writer: u8,
) -> Result<Vc<()>> {
    let _ = writer;
    FileSystem::root(*fs)
        .await?
        .join(&path)?
        .write_bound(FileContent::Content(File::from(text)).cell())
        .await?
        .await?;
    Ok(Vc::cell(()))
}

#[turbo_tasks::function(operation, root)]
fn root_path(fs: ResolvedVc<DiskFileSystem>) -> Vc<turbo_tasks_fs::FileSystemPath> {
    FileSystem::root(*fs)
}

#[turbo_tasks::function(operation, root)]
async fn capture(operation: OperationVc<()>) -> Result<Vc<Effects>> {
    operation.read_strongly_consistent().await?;
    Ok(take_effects(operation).await?.cell())
}

async fn publish(op: OperationVc<Effects>) -> Result<()> {
    read_strongly_consistent_and_apply_effects(op, |e| e).await?;
    Ok(())
}

struct Setup {
    tt: Arc<TurboTasks<TurboTasksBackend>>,
    _dir: tempfile::TempDir,
    path: PathBuf,
    root: RcStr,
}

fn setup() -> Result<Setup> {
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            num_workers: Some(4),
            small_preallocation: true,
            ..Default::default()
        },
        noop_backing_storage(),
    ));
    let dir = tempfile::tempdir()?;
    let path = fs::canonicalize(dir.path())?;
    let root = path.to_str().context("Non-UTF8 path")?.into();
    Ok(Setup {
        tt,
        _dir: dir,
        path,
        root,
    })
}

fn read(path: &std::path::Path) -> String {
    fs::read_to_string(path).unwrap_or_else(|_| "(none)".into())
}

/// A map writer that executes but isn't published leaves no file once the build finishes, while
/// published maps stay.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unpublished_early_maps_are_removed() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);

                let old = capture(write_map(fs_vc, "old.js.map".into(), "old".into(), 0));
                old.read_strongly_consistent().await?;
                let written_early = read(&path.join("old.js.map"));
                publish(capture(write_map(
                    fs_vc,
                    "kept.js.map".into(),
                    "kept".into(),
                    0,
                )))
                .await?;
                disk.finish_build_writes().await?;
                anyhow::Ok((
                    written_early,
                    read(&path.join("old.js.map")),
                    read(&path.join("kept.js.map")),
                ))
            }
        })
        .await;
    tt.stop_and_wait().await;
    assert_eq!(
        result?,
        ("old".to_string(), "(none)".to_string(), "kept".to_string())
    );
    Ok(())
}

/// Finishing waits for an early write that's still in progress, and removes its file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn early_writes_in_progress_are_drained() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    let reached = Arc::new(watch::channel(false).0);
    let released = Arc::new(watch::channel(false).0);
    build_write_test_hooks::set(Some(Arc::new({
        let reached = reached.clone();
        let released = released.clone();
        move || {
            let reached = reached.clone();
            let mut released = released.subscribe();
            async move {
                reached.send_replace(true);
                let _ = released.wait_for(|released| *released).await;
            }
            .boxed()
        }
    })));
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);

                let late = capture(write_map(fs_vc, "late.js.map".into(), "late".into(), 0));
                let drive = async {
                    reached.subscribe().wait_for(|reached| *reached).await?;
                    let finish = disk.finish_build_writes();
                    tokio::pin!(finish);
                    let finished_while_writing =
                        tokio::time::timeout(Duration::from_millis(300), finish.as_mut())
                            .await
                            .is_ok();
                    released.send_replace(true);
                    finish.await?;
                    anyhow::Ok(finished_while_writing)
                };
                let (executed, finished_while_writing) =
                    futures::future::join(late.read_strongly_consistent(), drive).await;
                executed?;
                let finished_while_writing = finished_while_writing?;
                let after_finish = read(&path.join("late.js.map"));

                anyhow::Ok((finished_while_writing, after_finish))
            }
        })
        .await;
    build_write_test_hooks::set(None);
    tt.stop_and_wait().await;
    let (finished_while_writing, after_finish) = result?;
    assert!(
        !finished_while_writing,
        "finished before the early write in progress"
    );
    assert_eq!(after_finish, "(none)");
    Ok(())
}

/// Another writer of the same bytes that's published keeps the map, whichever early write of it
/// landed last.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn published_identical_map_is_kept() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);

                // The unpublished writer lands first, then the published one replaces it.
                capture(write_map(fs_vc, "first.js.map".into(), "same".into(), 0))
                    .read_strongly_consistent()
                    .await?;
                publish(capture(write_map(
                    fs_vc,
                    "first.js.map".into(),
                    "same".into(),
                    1,
                )))
                .await?;

                // The published writer lands first, then the unpublished one replaces it before
                // it's published.
                let published = capture(write_map(fs_vc, "last.js.map".into(), "same".into(), 1));
                published.read_strongly_consistent().await?;
                capture(write_map(fs_vc, "last.js.map".into(), "same".into(), 0))
                    .read_strongly_consistent()
                    .await?;
                publish(published).await?;

                disk.finish_build_writes().await?;
                anyhow::Ok((
                    read(&path.join("first.js.map")),
                    read(&path.join("last.js.map")),
                ))
            }
        })
        .await;
    tt.stop_and_wait().await;
    assert_eq!(result?, ("same".to_string(), "same".to_string()));
    Ok(())
}

/// A second writer of an output that was written early is deferred: it doesn't replace the
/// early write, and the published output is kept.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn second_writer_does_not_replace_an_early_write() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);

                let selected =
                    capture(write_map(fs_vc, "page.js.map".into(), "selected".into(), 0));
                selected.read_strongly_consistent().await?;
                capture(write_map(fs_vc, "page.js.map".into(), "other".into(), 0))
                    .read_strongly_consistent()
                    .await?;
                let before_publication = read(&path.join("page.js.map"));
                publish(selected).await?;
                let after_publication = read(&path.join("page.js.map"));
                disk.finish_build_writes().await?;
                anyhow::Ok([
                    before_publication,
                    after_publication,
                    read(&path.join("page.js.map")),
                ])
            }
        })
        .await;
    tt.stop_and_wait().await;
    assert_eq!(result?, ["selected", "selected", "selected"]);
    Ok(())
}

/// Writes the content of `source.txt` to `out.txt`.
#[turbo_tasks::function(operation, root)]
async fn copy_source(fs: ResolvedVc<DiskFileSystem>) -> Result<Vc<()>> {
    let root = FileSystem::root(*fs).await?;
    let source = root.join("source.txt")?.read().await?;
    let text = source
        .as_content()
        .context("missing source.txt")?
        .content()
        .to_str()?
        .to_string();
    root.join("out.txt")?
        .write_bound(FileContent::Content(File::from(text)).cell())
        .await?
        .await?;
    Ok(Vc::cell(()))
}

/// Once a successful publication selected an output, its writer doesn't write it early anymore
/// during the build: a re-execution that isn't published doesn't replace it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn published_output_is_not_written_early_again() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    fs::write(path.join("source.txt"), "a")?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);
                let op = capture(copy_source(fs_vc));
                publish(op).await?;
                fs::write(path.join("source.txt"), "b")?;
                disk.invalidate();
                op.read_strongly_consistent().await?;
                let after_reexecution = read(&path.join("out.txt"));
                disk.finish_build_writes().await?;
                anyhow::Ok((after_reexecution, read(&path.join("out.txt"))))
            }
        })
        .await;
    tt.stop_and_wait().await;
    assert_eq!(result?, ("a".to_string(), "a".to_string()));
    Ok(())
}

/// Reconciling removes what's not selected so far. Writes stay deferred until early writes are
/// resumed, and are tracked again after that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconciling_cleans_up_before_the_next_phase() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);
                publish(capture(write_map(
                    fs_vc,
                    "kept.txt".into(),
                    "kept".into(),
                    0,
                )))
                .await?;
                capture(write_map(fs_vc, "first.txt".into(), "first".into(), 0))
                    .read_strongly_consistent()
                    .await?;
                disk.reconcile_build_writes().await?;
                let after_reconcile = (read(&path.join("kept.txt")), read(&path.join("first.txt")));
                capture(write_map(fs_vc, "sealed.txt".into(), "sealed".into(), 0))
                    .read_strongly_consistent()
                    .await?;
                let written_while_sealed = read(&path.join("sealed.txt"));
                disk.resume_build_writes();
                capture(write_map(fs_vc, "second.txt".into(), "second".into(), 0))
                    .read_strongly_consistent()
                    .await?;
                let second_written_early = read(&path.join("second.txt"));
                disk.finish_build_writes().await?;
                anyhow::Ok((
                    after_reconcile,
                    written_while_sealed,
                    second_written_early,
                    read(&path.join("kept.txt")),
                    read(&path.join("second.txt")),
                ))
            }
        })
        .await;
    tt.stop_and_wait().await;
    assert_eq!(
        result?,
        (
            ("kept".to_string(), "(none)".to_string()),
            "(none)".to_string(),
            "second".to_string(),
            "kept".to_string(),
            "(none)".to_string()
        )
    );
    Ok(())
}

/// Writes a map named after the content of `source.txt`.
#[turbo_tasks::function(operation, root)]
async fn write_map_for_source(fs: ResolvedVc<DiskFileSystem>) -> Result<Vc<()>> {
    let root = FileSystem::root(*fs).await?;
    let source = root.join("source.txt")?.read().await?;
    let name = source
        .as_content()
        .context("missing source.txt")?
        .content()
        .to_str()?
        .to_string();
    root.join(&format!("{name}.js.map"))?
        .write_bound(FileContent::Content(File::from(name)).cell())
        .await?
        .await?;
    Ok(Vc::cell(()))
}

/// A map that an attempt applied before its plan turned out to be obsolete isn't kept if the
/// plan that's finally published doesn't select it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn map_applied_by_a_rejected_attempt_is_removed() -> Result<()> {
    use turbo_tasks::publication_test_hooks::{self, Point};

    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    fs::write(path.join("source.txt"), "a")?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);

                let armed = Arc::new(std::sync::atomic::AtomicBool::new(true));
                let edit = {
                    let path = path.clone();
                    let disk = disk.clone();
                    move || {
                        fs::write(path.join("source.txt"), "b").unwrap();
                        disk.invalidate();
                    }
                };
                publication_test_hooks::set(Some(Arc::new(move |point| {
                    let edit_now = point == Point::Applied
                        && armed.swap(false, std::sync::atomic::Ordering::SeqCst);
                    if edit_now {
                        edit();
                    }
                    async {}.boxed()
                })));
                let published = publish(capture(write_map_for_source(fs_vc))).await;
                publication_test_hooks::set(None);
                published?;
                let a_after_publication = read(&path.join("a.js.map"));
                disk.finish_build_writes().await?;
                anyhow::Ok([
                    a_after_publication,
                    read(&path.join("a.js.map")),
                    read(&path.join("b.js.map")),
                ])
            }
        })
        .await;
    turbo_tasks::publication_test_hooks::set(None);
    tt.stop_and_wait().await;
    // The write task of `a.js.map` executes again with the content cell now holding `b`, but
    // doesn't write it: it's bound to the content it was declared with.
    assert_eq!(result?, ["a", "(none)", "b"]);
    Ok(())
}

/// Writes `page.js.map` with `V2` while `source.txt` is `b`, and nothing otherwise.
#[turbo_tasks::function(operation, root)]
async fn write_v2_while_b(fs: ResolvedVc<DiskFileSystem>) -> Result<Vc<()>> {
    let root = FileSystem::root(*fs).await?;
    let source = root.join("source.txt")?.read().await?;
    if source
        .as_content()
        .context("missing source.txt")?
        .content()
        .to_str()?
        == "b"
    {
        root.join("page.js.map")?
            .write_bound(FileContent::Content(File::from("V2")).cell())
            .await?
            .await?;
    }
    Ok(Vc::cell(()))
}

/// Publishes `page.js.map` with `V1`, then runs a publication whose first attempt installs `V2`
/// there but is rejected, and whose retry doesn't write it. With `replace`, a successful
/// publication then selects `V2`.
async fn publish_v1_then_rejected_v2(replace: bool) -> Result<(Result<()>, String)> {
    use turbo_tasks::publication_test_hooks::{self, Point};

    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    fs::write(path.join("source.txt"), "b")?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);
                publish(capture(write_map(
                    fs_vc,
                    "page.js.map".into(),
                    "V1".into(),
                    0,
                )))
                .await?;

                let armed = Arc::new(std::sync::atomic::AtomicBool::new(true));
                let edit = {
                    let path = path.clone();
                    let disk = disk.clone();
                    move || {
                        fs::write(path.join("source.txt"), "c").unwrap();
                        disk.invalidate();
                    }
                };
                publication_test_hooks::set(Some(Arc::new(move |point| {
                    if point == Point::Applied
                        && armed.swap(false, std::sync::atomic::Ordering::SeqCst)
                    {
                        edit();
                    }
                    async {}.boxed()
                })));
                let published = publish(capture(write_v2_while_b(fs_vc))).await;
                publication_test_hooks::set(None);
                published?;
                if replace {
                    publish(capture(write_map(
                        fs_vc,
                        "page.js.map".into(),
                        "V2".into(),
                        1,
                    )))
                    .await?;
                }
                let finished = disk.finish_build_writes().await;
                anyhow::Ok((finished, read(&path.join("page.js.map"))))
            }
        })
        .await;
    turbo_tasks::publication_test_hooks::set(None);
    tt.stop_and_wait().await;
    result
}

/// A map that a successful publication selected, then a rejected attempt replaced with other
/// content, fails the build instead of being kept with the wrong content.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn selected_map_replaced_by_a_rejected_attempt_fails_the_build() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let (finished, content) = publish_v1_then_rejected_v2(false).await?;
    assert_eq!(content, "V2");
    let err = finished.expect_err("the build must not finish with the wrong map");
    assert!(format!("{err:#}").contains("page.js.map"), "{err:#}");
    Ok(())
}

/// A map that a later successful publication selects with other content is kept.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn map_replaced_by_a_later_selection_is_kept() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let (finished, content) = publish_v1_then_rejected_v2(true).await?;
    finished?;
    assert_eq!(content, "V2");
    Ok(())
}

/// Writes `p.js.map` with `X` while `source.txt` is `b`, and nothing otherwise.
#[turbo_tasks::function(operation, root)]
async fn write_x_while_b(fs: ResolvedVc<DiskFileSystem>) -> Result<Vc<()>> {
    let root = FileSystem::root(*fs).await?;
    let source = root.join("source.txt")?.read().await?;
    if source
        .as_content()
        .context("missing source.txt")?
        .content()
        .to_str()?
        == "b"
    {
        root.join("p.js.map")?
            .write_bound(FileContent::Content(File::from("X")).cell())
            .await?
            .await?;
    }
    Ok(Vc::cell(()))
}

/// A file that publication kept because it had the content already wasn't installed by the
/// build: it stays when the plan that's finally published omits it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn kept_file_that_the_build_did_not_install_is_not_removed() -> Result<()> {
    use turbo_tasks::publication_test_hooks::{self, Point};

    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    fs::write(path.join("source.txt"), "b")?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);

                let op = capture(write_x_while_b(fs_vc));
                op.read_strongly_consistent().await?;
                // Replaced by an equal file that the build doesn't own.
                // Created while the early write's file still exists, so it's a different file.
                fs::write(path.join("replacement"), "X")?;
                // Permissions are part of the content.
                fs::set_permissions(
                    path.join("replacement"),
                    fs::metadata(path.join("p.js.map"))?.permissions(),
                )?;
                fs::rename(path.join("replacement"), path.join("p.js.map"))?;

                let armed = Arc::new(std::sync::atomic::AtomicBool::new(true));
                let edit = {
                    let path = path.clone();
                    let disk = disk.clone();
                    move || {
                        fs::write(path.join("source.txt"), "c").unwrap();
                        disk.invalidate();
                    }
                };
                publication_test_hooks::set(Some(Arc::new(move |point| {
                    if point == Point::Applied
                        && armed.swap(false, std::sync::atomic::Ordering::SeqCst)
                    {
                        edit();
                    }
                    async {}.boxed()
                })));
                let published = publish(op).await;
                publication_test_hooks::set(None);
                published?;
                disk.finish_build_writes().await?;
                anyhow::Ok(read(&path.join("p.js.map")))
            }
        })
        .await;
    turbo_tasks::publication_test_hooks::set(None);
    tt.stop_and_wait().await;
    assert_eq!(result?, "X");
    Ok(())
}

/// Links `p.js.map` to `target.txt`.
#[cfg(unix)]
#[turbo_tasks::function(operation, root)]
async fn link_map(fs: ResolvedVc<DiskFileSystem>) -> Result<Vc<()>> {
    let root = FileSystem::root(*fs).await?;
    root.join("p.js.map")?
        .write_link(
            turbo_tasks_fs::WriteLinkContent {
                target: root.join("target.txt")?,
                target_type: turbo_tasks_fs::WriteLinkTargetType::FileNonPortable,
            }
            .cell(),
        )
        .await?;
    Ok(Vc::cell(()))
}

/// A link that a successful publication selects where an early map was written is kept.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn selected_link_over_an_early_map_is_kept() -> Result<()> {
    let _serial = SERIAL.lock().await;
    let Setup {
        tt,
        _dir,
        path,
        root,
    } = setup()?;
    fs::write(path.join("target.txt"), "target")?;
    let result = tt
        .run_once({
            let path = path.clone();
            async move {
                let fs_op = disk(root);
                let fs_vc = fs_op.resolve().strongly_consistent().await?;
                let disk = fs_op.read_strongly_consistent().await?;
                disk.begin_build_writes(&*root_path(fs_vc).read_strongly_consistent().await?, None);
                capture(write_map(fs_vc, "p.js.map".into(), "map".into(), 0))
                    .read_strongly_consistent()
                    .await?;
                publish(capture(link_map(fs_vc))).await?;
                disk.finish_build_writes().await?;
                anyhow::Ok(
                    fs::symlink_metadata(path.join("p.js.map"))?
                        .file_type()
                        .is_symlink(),
                )
            }
        })
        .await;
    tt.stop_and_wait().await;
    assert!(result?, "the selected link was removed");
    Ok(())
}
