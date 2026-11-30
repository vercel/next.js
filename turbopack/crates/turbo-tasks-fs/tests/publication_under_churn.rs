#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Publication while unrelated work keeps the change epoch moving, like an in-task publication
//! (`turbopack-node`'s evaluate pool) running during a compilation. The change epoch is
//! process-global, so every change counts, related to the published root or not.
//!
//! Each test counts the attempts (`Point::Captured`) every publication needs. More than
//! `MAX_OBSOLETE_PLANS` (16) attempts means publication gave up checking currentness and wrote
//! unchecked. The churn tests only report the counts, so they are ignored by default.

use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result};
use futures::FutureExt;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    Effects, ResolvedVc, State, TryJoinIterExt, TurboTasks, Vc, publication_test_hooks,
    read_strongly_consistent_and_apply_effects, read_strongly_consistent_and_apply_effects_in_task,
    take_effects,
};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{DiskFileSystem, File, FileContent, FileSystem};

/// Serializes the tests in this module: the publication hook is process-global.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Attempts after which publication stops checking currentness (`MAX_OBSOLETE_PLANS`).
const MAX_CHECKED_ATTEMPTS: usize = 16;

/// Publications per measurement, at least. Under churn, publication continues until the churn has
/// completed `MIN_CHURN_ROUNDS` rounds since the first publication started, so that they overlap.
const PUBLICATIONS: u32 = 20;
const MIN_CHURN_ROUNDS: usize = 3;
const MAX_PUBLICATIONS: u32 = 5000;

#[turbo_tasks::function(operation, root)]
fn disk(root: RcStr) -> Vc<DiskFileSystem> {
    DiskFileSystem::new("churn".into(), Vc::cell(root))
}

#[turbo_tasks::function(operation, root)]
async fn write_output(fs: ResolvedVc<DiskFileSystem>, index: u32) -> Result<Vc<()>> {
    FileSystem::root(*fs)
        .await?
        .join(&format!("out{index}.txt"))?
        .write(FileContent::Content(File::from(format!("output {index}"))).cell())
        .await?;
    Ok(Vc::cell(()))
}

#[turbo_tasks::value(serialization = "skip")]
struct WithEffects {
    effects: Effects,
}

#[turbo_tasks::function(operation, root)]
async fn with_effects(fs: ResolvedVc<DiskFileSystem>, index: u32) -> Result<Vc<WithEffects>> {
    let operation = write_output(fs, index);
    operation.read_strongly_consistent().await?;
    let effects = take_effects(operation).await?;
    Ok(WithEffects { effects }.cell())
}

/// Publishes from inside a task, like `create_evaluate_pool_assets_operation`.
#[turbo_tasks::function(operation, root)]
async fn publish_in_task(fs: ResolvedVc<DiskFileSystem>, index: u32) -> Result<Vc<()>> {
    read_strongly_consistent_and_apply_effects_in_task(with_effects(fs, index), |v| &v.effects)
        .await?;
    Ok(Vc::cell(()))
}

/// A compilation step: a fresh task per `(round, index)`, so every round connects new children.
#[turbo_tasks::function]
fn leaf(round: u32, index: u32) -> Vc<u32> {
    Vc::cell(round.wrapping_mul(31).wrapping_add(index))
}

#[turbo_tasks::function(operation, root)]
async fn compile(lane: u32, round: u32, width: u32) -> Result<Vc<u32>> {
    let leaves = (0..width)
        .map(|index| leaf(lane.wrapping_mul(1 << 20).wrapping_add(round), index))
        .map(|leaf| async move { leaf.await })
        .try_join()
        .await?;
    Ok(Vc::cell(
        leaves
            .iter()
            .fold(0u32, |sum, leaf| sum.wrapping_add(**leaf)),
    ))
}

#[turbo_tasks::value]
struct Counter {
    state: State<u32>,
}

#[turbo_tasks::function(operation, root)]
fn counter(_lane: u32) -> Vc<Counter> {
    Counter {
        state: State::new(0),
    }
    .cell()
}

#[turbo_tasks::function(operation, root)]
async fn read_counter(counter: ResolvedVc<Counter>) -> Result<Vc<u32>> {
    Ok(Vc::cell(*counter.await?.state.get()))
}

/// Reads the counter, so a counter write invalidates it.
#[turbo_tasks::function]
async fn mid(counter: ResolvedVc<Counter>, index: u32) -> Result<Vc<u32>> {
    Ok(Vc::cell(counter.await?.state.get().wrapping_add(index)))
}

/// Depends on `mid`'s cell, so `mid` recomputing changes a cell with a dependent.
#[turbo_tasks::function]
async fn top(counter: ResolvedVc<Counter>, index: u32) -> Result<Vc<u32>> {
    Ok(Vc::cell(mid(*counter, index).await?.wrapping_mul(3)))
}

#[turbo_tasks::function(operation, root)]
async fn recompute(counter: ResolvedVc<Counter>, width: u32) -> Result<Vc<u32>> {
    let tops = (0..width)
        .map(|index| top(*counter, index))
        .map(|top| async move { top.await })
        .try_join()
        .await?;
    Ok(Vc::cell(
        tops.iter().fold(0u32, |sum, top| sum.wrapping_add(**top)),
    ))
}

#[derive(Clone, Copy, Debug)]
enum Churn {
    None,
    /// Rounds of a compilation that keeps creating tasks: `lanes` concurrent loops, each round
    /// connecting `width` new leaf tasks.
    Compile {
        lanes: u32,
        width: u32,
    },
    /// A `State` with a reader set in a loop, like file watcher events.
    StateWrites,
    /// Like `StateWrites`, but in `lanes` concurrent loops, and every write invalidates `width`
    /// readers whose recomputed cells invalidate one dependent each, like a recompilation after an
    /// edit.
    Recompute {
        lanes: u32,
        width: u32,
    },
}

#[derive(Clone, Copy, Debug)]
enum Caller {
    TopLevel,
    InTask,
}

struct Outcome {
    /// Attempts per publication, in order.
    attempts: Vec<usize>,
    /// Churn rounds completed while publications ran.
    churn_rounds: usize,
}

impl Outcome {
    fn unchecked(&self) -> usize {
        self.attempts
            .iter()
            .filter(|&&a| a > MAX_CHECKED_ATTEMPTS)
            .count()
    }
}

async fn measure(caller: Caller, churn: Churn) -> Result<Outcome> {
    let _serial = SERIAL.lock().await;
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
    let root: RcStr = path.to_str().context("Non-UTF8 path")?.into();

    let captured = Arc::new(AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let churn_rounds = Arc::new(AtomicUsize::new(0));

    let churn_task = tokio::spawn({
        let tt = tt.clone();
        let stop = stop.clone();
        let churn_rounds = churn_rounds.clone();
        async move {
            tt.run_once(async move {
                match churn {
                    Churn::None => {}
                    Churn::Compile { lanes, width } => {
                        (0..lanes)
                            .map(|lane| {
                                let stop = stop.clone();
                                let churn_rounds = churn_rounds.clone();
                                async move {
                                    let mut round = 0;
                                    while !stop.load(Ordering::SeqCst) {
                                        compile(lane, round, width)
                                            .read_strongly_consistent()
                                            .await?;
                                        round += 1;
                                        churn_rounds.fetch_add(1, Ordering::SeqCst);
                                    }
                                    anyhow::Ok(())
                                }
                            })
                            .try_join()
                            .await?;
                    }
                    Churn::StateWrites => {
                        let counter = counter(0).resolve().strongly_consistent().await?;
                        let mut value = 0;
                        while !stop.load(Ordering::SeqCst) {
                            read_counter(counter).read_strongly_consistent().await?;
                            value += 1;
                            counter.await?.state.set(value);
                            churn_rounds.fetch_add(1, Ordering::SeqCst);
                            tokio::task::yield_now().await;
                        }
                    }
                    Churn::Recompute { lanes, width } => {
                        (0..lanes)
                            .map(|lane| {
                                let stop = stop.clone();
                                let churn_rounds = churn_rounds.clone();
                                async move {
                                    let counter =
                                        counter(lane).resolve().strongly_consistent().await?;
                                    let mut value = 0;
                                    while !stop.load(Ordering::SeqCst) {
                                        recompute(counter, width)
                                            .read_strongly_consistent()
                                            .await?;
                                        value += 1;
                                        counter.await?.state.set(value);
                                        churn_rounds.fetch_add(1, Ordering::SeqCst);
                                    }
                                    anyhow::Ok(())
                                }
                            })
                            .try_join()
                            .await?;
                    }
                }
                anyhow::Ok(())
            })
            .await
        }
    });

    let result = tt
        .run_once({
            let captured = captured.clone();
            let churn_rounds = churn_rounds.clone();
            async move {
                let fs_vc = disk(root).resolve().strongly_consistent().await?;
                {
                    let captured = captured.clone();
                    publication_test_hooks::set(Some(Arc::new(move |point| {
                        if point == publication_test_hooks::Point::Captured {
                            captured.fetch_add(1, Ordering::SeqCst);
                        }
                        async {}.boxed()
                    })));
                }

                // Let the churn get going.
                tokio::time::sleep(Duration::from_millis(50)).await;

                let rounds_before = churn_rounds.load(Ordering::SeqCst);
                let mut attempts = Vec::new();
                let mut index = 0;
                while index < PUBLICATIONS
                    || (!matches!(churn, Churn::None)
                        && index < MAX_PUBLICATIONS
                        && churn_rounds.load(Ordering::SeqCst) - rounds_before < MIN_CHURN_ROUNDS)
                {
                    let before = captured.load(Ordering::SeqCst);
                    let published = async {
                        match caller {
                            Caller::TopLevel => {
                                read_strongly_consistent_and_apply_effects(
                                    with_effects(fs_vc, index),
                                    |v| &v.effects,
                                )
                                .await?;
                            }
                            Caller::InTask => {
                                publish_in_task(fs_vc, index)
                                    .read_strongly_consistent()
                                    .await?;
                            }
                        }
                        anyhow::Ok(())
                    };
                    tokio::time::timeout(Duration::from_secs(30), published)
                        .await
                        .context("publication did not finish")??;
                    attempts.push(captured.load(Ordering::SeqCst) - before);
                    index += 1;
                }
                let rounds = churn_rounds.load(Ordering::SeqCst) - rounds_before;

                anyhow::Ok((attempts, rounds))
            }
        })
        .await;
    stop.store(true, Ordering::SeqCst);
    churn_task.await??;
    publication_test_hooks::set(None);
    tt.stop_and_wait().await;
    let (attempts, churn_rounds) = result?;
    for index in 0..attempts.len() {
        assert_eq!(
            fs::read_to_string(path.join(format!("out{index}.txt")))?,
            format!("output {index}")
        );
    }
    let outcome = Outcome {
        attempts,
        churn_rounds,
    };
    let retried = outcome.attempts.iter().filter(|&&a| a > 1).count();
    println!(
        "{caller:?} under {churn:?}: {} publications over {} churn rounds, {retried} retried, max \
         {} attempts, {} unchecked",
        outcome.attempts.len(),
        outcome.churn_rounds,
        outcome.attempts.iter().max().unwrap(),
        outcome.unchecked(),
    );
    Ok(outcome)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_churn_every_publication_is_checked_once() -> Result<()> {
    for caller in [Caller::TopLevel, Caller::InTask] {
        let outcome = measure(caller, Churn::None).await?;
        assert!(outcome.attempts.iter().all(|&a| a == 1), "{caller:?}");
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "measurement: run with `--ignored --nocapture`, preferably with `--release`"]
async fn publication_under_compile_churn() -> Result<()> {
    for caller in [Caller::TopLevel, Caller::InTask] {
        for (lanes, width) in [(1, 64), (4, 1000)] {
            let outcome = measure(caller, Churn::Compile { lanes, width }).await?;
            assert!(outcome.churn_rounds > 0);
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "measurement: run with `--ignored --nocapture`, preferably with `--release`"]
async fn publication_under_state_churn() -> Result<()> {
    for caller in [Caller::TopLevel, Caller::InTask] {
        let outcome = measure(caller, Churn::StateWrites).await?;
        assert!(outcome.churn_rounds > 0);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "measurement: run with `--ignored --nocapture`, preferably with `--release`"]
async fn publication_under_recompute_churn() -> Result<()> {
    for caller in [Caller::TopLevel, Caller::InTask] {
        for (lanes, width) in [(1, 10), (1, 1000), (4, 1000)] {
            let outcome = measure(caller, Churn::Recompute { lanes, width }).await?;
            assert!(outcome.churn_rounds > 0);
        }
    }
    Ok(())
}
