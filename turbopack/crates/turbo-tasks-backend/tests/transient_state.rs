#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! `TransientState` is lost with the session, so only tasks that aren't reused in later sessions
//! may depend on it.

mod util;

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use turbo_tasks::{
    ResolvedVc, State, TransientInstance, TransientState, Vc, backend::TurboTasksExecutionError,
};

use crate::util::{create_persistence_dir, create_tt, reopen_tt_without_gc};

/// A persisted value with a field that is only valid within a session.
#[turbo_tasks::value(evict = "never", eq = "manual", cell = "new")]
struct Container {
    persisted: State<u32>,
    #[bincode(skip)]
    session: TransientState<u32>,
}

/// The number of executions of `create_container(true)`. The tests can run in the same process, so
/// only one of them counts.
static COUNTED_EXECUTIONS: AtomicU32 = AtomicU32::new(0);

#[turbo_tasks::function(operation, root)]
fn create_container(counted: bool) -> Vc<Container> {
    if counted {
        COUNTED_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    }
    Container {
        persisted: State::new(1),
        session: TransientState::default(),
    }
    .cell()
}

#[turbo_tasks::function(operation, root)]
async fn read_persisted(container: ResolvedVc<Container>) -> Result<Vc<u32>> {
    Ok(Vc::cell(*container.await?.session.get()))
}

#[turbo_tasks::function(operation, root, session_dependent)]
async fn read_session_dependent(container: ResolvedVc<Container>) -> Result<Vc<u32>> {
    Ok(Vc::cell(*container.await?.session.get()))
}

/// The transient argument makes this a transient task. It has to be used, because unused arguments
/// are not part of the task's inputs.
#[turbo_tasks::function(operation, root)]
async fn read_transient(
    container: ResolvedVc<Container>,
    offset: TransientInstance<u32>,
) -> Result<Vc<u32>> {
    Ok(Vc::cell(*container.await?.session.get() + *offset))
}

/// The message of the panic that made a task fail.
fn panic_message(error: &anyhow::Error) -> String {
    match error.root_cause().downcast_ref() {
        Some(TurboTasksExecutionError::Panic(panic)) => panic.to_string(),
        _ => panic!("expected a panic, but got: {error:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_tasks_that_are_not_reused_may_read() {
    let (tt, _dir) = create_tt("only_tasks_that_are_not_reused_may_read");
    let result = turbo_tasks::run_once(tt.clone(), async move {
        let container_op = create_container(false);
        let container = container_op.resolve().strongly_consistent().await?;

        let error = read_persisted(container)
            .read_strongly_consistent()
            .await
            .expect_err("a persisted task must not depend on a TransientState");
        let message = panic_message(&error);
        assert!(
            message.contains("TransientState::get()") && message.contains("session_dependent"),
            "unexpected panic: {message}"
        );

        // Both of these are invalidated by a change, like the readers of a `State`.
        let session_dependent = read_session_dependent(container);
        let transient = read_transient(container, TransientInstance::new(10));
        assert_eq!(*session_dependent.read_strongly_consistent().await?, 0);
        assert_eq!(*transient.read_strongly_consistent().await?, 10);
        container_op
            .read_strongly_consistent()
            .await?
            .session
            .set(5);
        assert_eq!(*session_dependent.read_strongly_consistent().await?, 5);
        assert_eq!(*transient.read_strongly_consistent().await?, 15);
        anyhow::Ok(())
    })
    .await;
    tt.stop_and_wait().await;
    result.unwrap();
}

/// A `TransientState` in a skipped field starts with its default in each session, without affecting
/// the persisted fields next to it. A `session_dependent` reader doesn't keep its old result.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn skipped_field_is_reset_by_a_restart() {
    let dir = create_persistence_dir("skipped_field_is_reset_by_a_restart");
    let mut first_session_executions = 0;
    for session in 0..2 {
        let tt = reopen_tt_without_gc(&dir);
        let result = turbo_tasks::run_once(tt.clone(), async move {
            let container_op = create_container(true);
            let container_vc = container_op.resolve().strongly_consistent().await?;
            let container = container_op.read_strongly_consistent().await?;
            let reader = read_session_dependent(container_vc);
            if session == 0 {
                container.persisted.set(2);
                container.session.set(5);
                assert_eq!(*reader.read_strongly_consistent().await?, 5);
            } else {
                assert_eq!(container.persisted.get_untracked(), 2);
                assert_eq!(*container.session.get_untracked(), 0);
                assert_eq!(*reader.read_strongly_consistent().await?, 0);
            }
            anyhow::Ok(())
        })
        .await;
        tt.stop_and_wait().await;
        result.unwrap();
        let executions = COUNTED_EXECUTIONS.load(Ordering::SeqCst);
        if session == 0 {
            // Not necessarily one: `verify_determinism` executes tasks again.
            assert!(executions > 0, "the container must have been created");
            first_session_executions = executions;
        } else {
            assert_eq!(
                executions, first_session_executions,
                "the container must be restored, not created again"
            );
        }
    }
}

/// Encoding a changed value takes its lock while holding a task lock, so a change must not take
/// task locks.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mutation_must_not_call_turbo_tasks() {
    #[turbo_tasks::function(operation, root)]
    fn mutate_and_call_turbo_tasks() -> Vc<()> {
        turbo_tasks::get_interior_mutator().mutate(turbo_tasks::invalidate_current_task);
        Vc::cell(())
    }

    let (tt, _dir) = create_tt("mutation_must_not_call_turbo_tasks");
    let result = turbo_tasks::run_once(tt.clone(), async move {
        let error = mutate_and_call_turbo_tasks()
            .read_strongly_consistent()
            .await
            .expect_err("calling turbo-tasks in a mutation must panic");
        let message = panic_message(&error);
        assert!(
            message.contains("InteriorMutator::mutate"),
            "unexpected panic: {message}"
        );
        anyhow::Ok(())
    })
    .await;
    tt.stop_and_wait().await;
    result.unwrap();
}
