#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

mod util;

use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use anyhow::Result;
use tokio::sync::Notify;
use turbo_tasks::{
    NonLocalValue, ReadRef, ResolvedVc, State, TransientInstance, TurboTasksApi, Vc,
};

use crate::util::create_tt;

#[turbo_tasks::value]
struct ChangingInput {
    state: State<u32>,
}

#[derive(NonLocalValue)]
struct ExecutionControl {
    started: AtomicUsize,
    #[turbo_tasks(unsafe_ignore)]
    started_notify: Notify,
    dropped: AtomicUsize,
    #[turbo_tasks(unsafe_ignore)]
    dropped_notify: Notify,
    #[turbo_tasks(unsafe_ignore)]
    releases: [Notify; 2],
}

impl ExecutionControl {
    fn new() -> Self {
        Self {
            started: AtomicUsize::new(0),
            started_notify: Notify::new(),
            dropped: AtomicUsize::new(0),
            dropped_notify: Notify::new(),
            releases: [Notify::new(), Notify::new()],
        }
    }
    async fn wait_for_started(&self, count: usize) {
        loop {
            let notified = self.started_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.started.load(Ordering::Acquire) >= count {
                return;
            }
            notified.await;
        }
    }
    async fn wait_for_dropped(&self, count: usize) {
        loop {
            let notified = self.dropped_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.dropped.load(Ordering::Acquire) >= count {
                return;
            }
            notified.await;
        }
    }
}

struct ExecutionDropGuard {
    control: TransientInstance<ExecutionControl>,
}
impl Drop for ExecutionDropGuard {
    fn drop(&mut self) {
        self.control.dropped.fetch_add(1, Ordering::Release);
        self.control.dropped_notify.notify_waiters();
    }
}

async fn execute_blocked(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<u32>> {
    let value = *input.await?.state.get();
    let _guard = ExecutionDropGuard {
        control: control.clone(),
    };
    let generation = control.started.fetch_add(1, Ordering::AcqRel);
    control.started_notify.notify_waiters();
    control.releases[generation].notified().await;
    Ok(Vc::cell(value))
}

#[turbo_tasks::function(root)]
async fn blocking_task(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<u32>> {
    execute_blocked(input, control).await
}

#[turbo_tasks::function(root, non_cancelable)]
async fn non_cancelable_blocking_task(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<u32>> {
    execute_blocked(input, control).await
}

#[turbo_tasks::function]
async fn blocking_middle(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<u32>> {
    Ok(Vc::cell(*blocking_task(*input, control).await?))
}

/// The parent completes without waiting for its speculative subtree. Invalidating this completed
/// parent can disconnect the child without depending on invalidation-triggered interruption.
#[turbo_tasks::function(operation, root)]
async fn select_subtree(
    selector: ResolvedVc<ChangingInput>,
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
    non_cancelable: bool,
) -> Result<Vc<u32>> {
    let selected = *selector.await?.state.get();
    if selected == 0 {
        if non_cancelable {
            let _ = non_cancelable_blocking_task(*input, control);
        } else {
            let _ = blocking_middle(*input, control);
        }
    }
    Ok(Vc::cell(selected))
}

/// Invalidation alone must not abort active work. Check the synchronous request counter before
/// releasing the old future; then strong consistency must wait for exactly one fresh execution.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalidation_keeps_active_execution_running() {
    let (tt, _dir) = create_tt("invalidation_keeps_active_execution_running");
    tt.task_statistics().enable();
    let control = TransientInstance::new(ExecutionControl::new());
    turbo_tasks::run_once(tt.clone(), {
        let tt = tt.clone();
        let control = control.clone();
        async move {
            let input = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let output = blocking_task(*input, control.clone());
            let driver = async {
                control.wait_for_started(1).await;
                input.await?.state.set(1);
                assert_eq!(
                    tt.task_statistics()
                        .get()
                        .unwrap()
                        .get(&BLOCKING_TASK_FUNCTION)
                        .abort_requested_inactive,
                    0
                );
                assert_eq!(control.dropped.load(Ordering::Acquire), 0);
                control.releases[0].notify_one();
                control.wait_for_started(2).await;
                control.releases[1].notify_one();
                anyhow::Ok(())
            };
            let (value, ()) = tokio::try_join!(output.strongly_consistent(), driver)?;
            assert_eq!(*value, 1);
            anyhow::Ok(())
        }
    })
    .await
    .unwrap();
    let stats = tt
        .task_statistics()
        .get()
        .unwrap()
        .get(&BLOCKING_TASK_FUNCTION);
    assert_eq!(stats.executions, 2);
    assert_eq!(stats.execution_completed, 2);
    assert_eq!(stats.abort_observed_inactive, 0);
    tt.stop_and_wait().await;
}

async fn disconnect_and_reconnect(stale: bool) {
    let (tt, _dir) = create_tt(if stale {
        "stale_then_inactive"
    } else {
        "inactive_subtree"
    });
    tt.task_statistics().enable();
    let control = TransientInstance::new(ExecutionControl::new());
    turbo_tasks::run_once(tt.clone(), {
        let control = control.clone();
        async move {
            let selector = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let input = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(10),
            }));
            let parent = select_subtree(selector, input, control.clone(), false);
            let _ = parent.connect();
            control.wait_for_started(1).await;
            if stale {
                input.await?.state.set(11);
            }
            selector.await?.state.set(1);
            assert_eq!(*parent.read_strongly_consistent().await?, 1);
            tokio::time::timeout(Duration::from_secs(5), control.wait_for_dropped(1))
                .await
                .expect("inactive grandchild was not aborted");
            selector.await?.state.set(0);
            let reconnect = parent.read_strongly_consistent();
            let release = async {
                control.wait_for_started(2).await;
                control.releases[1].notify_one();
                anyhow::Ok(())
            };
            tokio::try_join!(reconnect, release)?;
            anyhow::Ok(())
        }
    })
    .await
    .unwrap();
    let stats = tt
        .task_statistics()
        .get()
        .unwrap()
        .get(&BLOCKING_TASK_FUNCTION);
    assert_eq!(stats.executions, 2);
    assert_eq!(stats.execution_completed, 1);
    assert_eq!(stats.abort_requested_inactive, 1);
    assert_eq!(stats.abort_observed_inactive, 1);
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inactive_subtree_is_aborted_and_restarts_when_reconnected() {
    disconnect_and_reconnect(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stale_execution_is_still_aborted_when_it_becomes_inactive() {
    disconnect_and_reconnect(true).await;
}

/// An inactive cancellation-unsafe future must still run to completion.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_cancelable_inactive_execution_runs_to_completion() {
    let (tt, _dir) = create_tt("non_cancelable_inactive_execution_runs_to_completion");
    tt.task_statistics().enable();
    let control = TransientInstance::new(ExecutionControl::new());
    turbo_tasks::run_once(tt.clone(), {
        let tt = tt.clone();
        let control = control.clone();
        async move {
            let selector = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let input = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(10),
            }));
            let parent = select_subtree(selector, input, control.clone(), true);
            let _ = parent.connect();
            control.wait_for_started(1).await;
            selector.await?.state.set(1);
            parent.read_strongly_consistent().await?;
            tokio::time::timeout(Duration::from_secs(5), async {
                while tt
                    .task_statistics()
                    .get()
                    .unwrap()
                    .get(&NON_CANCELABLE_BLOCKING_TASK_FUNCTION)
                    .abort_skipped_inactive
                    == 0
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("no inactive request was recorded");
            assert_eq!(control.dropped.load(Ordering::Acquire), 0);
            control.releases[0].notify_one();
            assert_eq!(
                *non_cancelable_blocking_task(*input, control.clone())
                    .strongly_consistent()
                    .await?,
                10
            );
            anyhow::Ok(())
        }
    })
    .await
    .unwrap();
    let stats = tt
        .task_statistics()
        .get()
        .unwrap()
        .get(&NON_CANCELABLE_BLOCKING_TASK_FUNCTION);
    assert_eq!(stats.execution_completed, 1);
    assert_eq!(stats.abort_skipped_inactive, 1);
    assert_eq!(stats.abort_observed_inactive, 0);
    tt.stop_and_wait().await;
}
