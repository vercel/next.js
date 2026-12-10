#![feature(arbitrary_self_types)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! `turbo_tasks::mark_session_dependent()` makes a task execution session dependent at runtime,
//! just like the static `#[turbo_tasks::function(session_dependent)]` attribute.

mod util;

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use anyhow::Result;
use turbo_tasks::Vc;

use crate::util::{create_persistence_dir, reopen_tt_with_gc};

static MARKED_EXECUTIONS: AtomicU32 = AtomicU32::new(0);
static UNMARKED_EXECUTIONS: AtomicU32 = AtomicU32::new(0);
static CONDITIONAL_EXECUTIONS: AtomicU32 = AtomicU32::new(0);

/// The "external" state read by [`marked`], changed between sessions.
static EXTERNAL_VALUE: AtomicU32 = AtomicU32::new(0);
/// Whether [`conditional`] marks itself as session dependent.
static CONDITIONAL_MARKS: AtomicBool = AtomicBool::new(false);

#[turbo_tasks::function]
fn marked() -> Vc<u32> {
    turbo_tasks::mark_session_dependent();
    MARKED_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    Vc::cell(EXTERNAL_VALUE.load(Ordering::SeqCst))
}

#[turbo_tasks::function]
fn unmarked() -> Vc<u32> {
    UNMARKED_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    Vc::cell(7)
}

#[turbo_tasks::function]
fn conditional() -> Vc<u32> {
    CONDITIONAL_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    if CONDITIONAL_MARKS.load(Ordering::SeqCst) {
        turbo_tasks::mark_session_dependent();
    }
    Vc::cell(1)
}

/// A non-session-dependent parent of [`marked`].
#[turbo_tasks::function]
async fn parent() -> Result<Vc<u32>> {
    Ok(Vc::cell(*marked().await? + 1))
}

#[turbo_tasks::value]
struct Results {
    parent: u32,
    unmarked: u32,
    conditional: u32,
}

#[turbo_tasks::function(operation, root)]
async fn root_op() -> Result<Vc<Results>> {
    Ok(Results {
        parent: *parent().await?,
        unmarked: *unmarked().await?,
        conditional: *conditional().await?,
    }
    .cell())
}

fn counts() -> (u32, u32, u32) {
    (
        MARKED_EXECUTIONS.load(Ordering::SeqCst),
        UNMARKED_EXECUTIONS.load(Ordering::SeqCst),
        CONDITIONAL_EXECUTIONS.load(Ordering::SeqCst),
    )
}

async fn run_session(dir: &tempfile::TempDir) -> (u32, u32, u32) {
    let tt = reopen_tt_with_gc(dir);
    let result = turbo_tasks::run_once(tt.clone(), async move {
        let results = root_op().read_strongly_consistent().await?;
        Ok((results.parent, results.unmarked, results.conditional))
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runtime_session_dependent_tasks_reexecute_after_restore() {
    let dir = create_persistence_dir("runtime_session_dependent");

    // Session 1: initial execution of everything.
    EXTERNAL_VALUE.store(1, Ordering::SeqCst);
    CONDITIONAL_MARKS.store(true, Ordering::SeqCst);
    assert_eq!(run_session(&dir).await, (2, 7, 1));
    assert_eq!(counts(), (1, 1, 1));

    // Session 2: the marked tasks re-execute, the unmarked one is restored from the cache. The
    // strongly consistent read of the parent observes the new value of `marked`.
    EXTERNAL_VALUE.store(2, Ordering::SeqCst);
    CONDITIONAL_MARKS.store(false, Ordering::SeqCst);
    assert_eq!(run_session(&dir).await, (3, 7, 1));
    assert_eq!(counts(), (2, 1, 2));

    // Session 3: `conditional` didn't mark its last execution, so it isn't session dependent
    // anymore.
    EXTERNAL_VALUE.store(3, Ordering::SeqCst);
    assert_eq!(run_session(&dir).await, (4, 7, 1));
    assert_eq!(counts(), (3, 1, 2));

    // Session 4: unchanged external state: `marked` re-executes, but the result stays the same.
    assert_eq!(run_session(&dir).await, (4, 7, 1));
    assert_eq!(counts(), (4, 1, 2));
}
