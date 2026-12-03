#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

mod util;

use std::{
    sync::{
        Barrier,
        atomic::{AtomicUsize, Ordering},
    },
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

/// Holds one poll open so the driver can deterministically choose whether completion or the
/// abort wrapper wins. The barrier is synchronous deliberately: yielding here would let abortion
/// win before the test has established its ordering.
#[derive(NonLocalValue)]
struct PausedPollControl {
    execution: TransientInstance<ExecutionControl>,
    #[turbo_tasks(unsafe_ignore)]
    first_poll_release: Barrier,
    finish_current_poll: bool,
}

impl PausedPollControl {
    fn new(finish_current_poll: bool) -> Self {
        Self {
            execution: TransientInstance::new(ExecutionControl::new()),
            first_poll_release: Barrier::new(2),
            finish_current_poll,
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

#[turbo_tasks::function(operation, root)]
async fn blocking_operation(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<u32>> {
    if *input.await?.state.get() == 0 {
        return Ok(Vc::cell(0));
    }
    execute_blocked(input, control).await
}

#[turbo_tasks::function(root)]
async fn paused_poll_task(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<PausedPollControl>,
) -> Result<Vc<u32>> {
    let value = *input.await?.state.get();
    let _guard = ExecutionDropGuard {
        control: control.execution.clone(),
    };
    let generation = control.execution.started.fetch_add(1, Ordering::AcqRel);
    control.execution.started_notify.notify_waiters();
    if generation == 0 {
        control.first_poll_release.wait();
        if !control.finish_current_poll {
            std::future::pending::<()>().await;
        }
    }
    Ok(Vc::cell(value))
}

#[turbo_tasks::function(operation, root)]
async fn select_paused_poll(
    selector: ResolvedVc<ChangingInput>,
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<PausedPollControl>,
) -> Result<Vc<u32>> {
    let selected = *selector.await?.state.get();
    if selected == 0 {
        let _ = paused_poll_task(*input, control);
    }
    Ok(Vc::cell(selected))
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

/// Invalidation drops active cancelable work promptly, but leaves opted-out futures running.
async fn invalidate_active(non_cancelable: bool) {
    let (tt, _dir) = create_tt(if non_cancelable {
        "invalidation_skips_non_cancelable_execution"
    } else {
        "invalidation_aborts_active_execution"
    });
    tt.task_statistics().enable();
    let native_fn = if non_cancelable {
        &NON_CANCELABLE_BLOCKING_TASK_FUNCTION
    } else {
        &BLOCKING_TASK_FUNCTION
    };
    let control = TransientInstance::new(ExecutionControl::new());
    turbo_tasks::run_once(tt.clone(), {
        let control = control.clone();
        async move {
            let input = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let output = if non_cancelable {
                non_cancelable_blocking_task(*input, control.clone())
            } else {
                blocking_task(*input, control.clone())
            };
            let driver = async {
                control.wait_for_started(1).await;
                input.await?.state.set(1);
                if non_cancelable {
                    assert_eq!(control.dropped.load(Ordering::Acquire), 0);
                    control.releases[0].notify_one();
                } else {
                    tokio::time::timeout(Duration::from_secs(5), control.wait_for_dropped(1))
                        .await
                        .expect("invalidated future was not dropped");
                }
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
    let stats = tt.task_statistics().get().unwrap().get(native_fn);
    assert_eq!(stats.executions, 2);
    assert_eq!(
        stats.execution_completed,
        if non_cancelable { 2 } else { 1 }
    );
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalidation_aborts_active_execution() {
    invalidate_active(false).await;
}

/// A top-level strong read can drive an operation through active-until-clean without a caller
/// edge or persistent root interest. Invalidation must not mistake that scheduling interest for
/// dead work.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalidation_restarts_operation_driven_by_strong_read() {
    let (tt, _dir) = create_tt("invalidation_restarts_operation_driven_by_strong_read");
    tt.task_statistics().enable();
    let control = TransientInstance::new(ExecutionControl::new());
    let input = turbo_tasks::run_once(tt.clone(), async {
        anyhow::Ok(ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
            state: State::new(0),
        })))
    })
    .await
    .unwrap();
    let result = tt
        .run({
            let control = control.clone();
            async move {
                let operation = blocking_operation(input, control.clone());
                assert_eq!(*operation.read_strongly_consistent().await?, 0);
                input.await?.state.set(1);
                let driver = async {
                    control.wait_for_started(1).await;
                    input.await?.state.set(2);
                    control.wait_for_dropped(1).await;
                    control.wait_for_started(2).await;
                    control.releases[1].notify_one();
                    anyhow::Ok(())
                };
                let (value, ()) = tokio::time::timeout(Duration::from_secs(5), async {
                    tokio::try_join!(operation.read_strongly_consistent(), driver)
                })
                .await
                .expect("invalidated operation lost its strongly consistent reader")?;
                assert_eq!(*value, 2);
                anyhow::Ok(())
            }
        })
        .await;
    tt.stop_and_wait().await;
    result.unwrap();
    assert_eq!(control.started.load(Ordering::Acquire), 2);
    let stats = tt
        .task_statistics()
        .get()
        .unwrap()
        .get(&BLOCKING_OPERATION_FUNCTION);
    assert_eq!(stats.executions, 3);
    assert_eq!(stats.execution_completed, 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalidation_skips_non_cancelable_execution() {
    invalidate_active(true).await;
}

async fn disconnect_and_reconnect() {
    let (tt, _dir) = create_tt("inactive_subtree");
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
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inactive_subtree_is_aborted_and_restarts_when_reconnected() {
    disconnect_and_reconnect().await;
}

/// An inactive cancellation-unsafe future must still run to completion.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_cancelable_inactive_execution_runs_to_completion() {
    let (tt, _dir) = create_tt("non_cancelable_inactive_execution_runs_to_completion");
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
            let parent = select_subtree(selector, input, control.clone(), true);
            let _ = parent.connect();
            control.wait_for_started(1).await;
            selector.await?.state.set(1);
            parent.read_strongly_consistent().await?;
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
    tt.stop_and_wait().await;
}

/// A Ready result from the poll in which abortion is requested uses normal stale bookkeeping.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn successful_completion_wins_abort_race() {
    let (tt, _dir) = create_tt("successful_completion_wins_abort_race");
    tt.task_statistics().enable();
    let control = TransientInstance::new(PausedPollControl::new(true));
    turbo_tasks::run_once(tt.clone(), {
        let control = control.clone();
        async move {
            let input = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let output = paused_poll_task(*input, control.clone());
            let driver = async {
                control.execution.wait_for_started(1).await;
                input.await?.state.set(1);
                control.first_poll_release.wait();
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
        .get(&PAUSED_POLL_TASK_FUNCTION);
    assert_eq!(stats.executions, 2);
    assert_eq!(stats.execution_completed, 2);
    tt.stop_and_wait().await;
}

/// Both triggers occur before the wrapper can observe either. Invalidation owns attribution,
/// but loss of the last caller must suppress the otherwise-immediate stale replacement.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalidation_then_inactivity_does_not_restart_dead_work() {
    let (tt, _dir) = create_tt("invalidation_then_inactivity_does_not_restart_dead_work");
    tt.task_statistics().enable();
    let control = TransientInstance::new(PausedPollControl::new(false));
    turbo_tasks::run_once(tt.clone(), {
        let control = control.clone();
        async move {
            let selector = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let input = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let parent = select_paused_poll(selector, input, control.clone());
            let _ = parent.connect();
            control.execution.wait_for_started(1).await;
            input.await?.state.set(1);
            selector.await?.state.set(1);
            assert_eq!(*parent.read_strongly_consistent().await?, 1);
            control.first_poll_release.wait();
            control.execution.wait_for_dropped(1).await;
            anyhow::Ok(())
        }
    })
    .await
    .unwrap();
    // Draining foreground work also lets an incorrectly scheduled replacement run; it would
    // finish immediately and increment these counts, rather than hiding behind a blocked future.
    tt.get_or_wait_aggregated_update_info(Duration::from_millis(1))
        .await;
    let stats = tt
        .task_statistics()
        .get()
        .unwrap()
        .get(&PAUSED_POLL_TASK_FUNCTION);
    assert_eq!(stats.executions, 1);
    assert_eq!(stats.execution_completed, 0);
    tt.stop_and_wait().await;
}

/// Exercise the scheduling race repeatedly with independently controlled generations. Exactly one
/// replacement must publish the new value, whether abortion or successful completion wins.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn completion_racing_invalidation_has_one_fresh_execution() {
    let (tt, _dir) = create_tt("completion_racing_invalidation_has_one_fresh_execution");
    tt.task_statistics().enable();
    turbo_tasks::run_once(tt.clone(), async move {
        for _ in 0..16 {
            let control = TransientInstance::new(ExecutionControl::new());
            let input = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let output = blocking_task(*input, control.clone());
            let driver = async {
                control.wait_for_started(1).await;
                // Wake the old future while this poll synchronously invalidates its input. A
                // different worker may complete the old poll before the request is observed.
                control.releases[0].notify_one();
                input.await?.state.set(1);
                control.wait_for_started(2).await;
                control.releases[1].notify_one();
                anyhow::Ok(())
            };
            let (value, ()) = tokio::try_join!(output.strongly_consistent(), driver)?;
            assert_eq!(*value, 1);
            assert_eq!(control.started.load(Ordering::Acquire), 2);
        }
        anyhow::Ok(())
    })
    .await
    .unwrap();
    let stats = tt
        .task_statistics()
        .get()
        .unwrap()
        .get(&BLOCKING_TASK_FUNCTION);
    assert_eq!(stats.executions, 32);
    assert!((16..=32).contains(&stats.execution_completed));
    tt.stop_and_wait().await;
}
