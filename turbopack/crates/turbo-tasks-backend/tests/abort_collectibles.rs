#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

mod util;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use anyhow::Result;
use tokio::{
    sync::Notify,
    time::{Duration, timeout},
};
use turbo_rcstr::RcStr;
use turbo_tasks::{
    CollectiblesSource, NonLocalValue, OperationVc, ReadRef, ResolvedVc, State, TransientInstance,
    ValueToString, Vc, VcValueTrait, backend::Backend, emit,
};

use crate::util::create_tt;

#[turbo_tasks::value]
struct ChangingInput {
    state: State<u32>,
}

#[turbo_tasks::value]
struct TestCollectible;

#[turbo_tasks::value_impl]
impl ValueToString for TestCollectible {
    #[turbo_tasks::function]
    fn to_string(&self) -> Vc<RcStr> {
        Vc::cell("collectible".into())
    }
}

#[derive(NonLocalValue)]
struct ExecutionControl {
    block_from_generation: usize,
    #[turbo_tasks(unsafe_ignore)]
    producer: std::sync::Mutex<Option<OperationVc<()>>>,
    started: AtomicUsize,
    non_emitting_started: AtomicUsize,
    emitted: AtomicUsize,
    suppress_emission: AtomicBool,
    #[turbo_tasks(unsafe_ignore)]
    progress_notify: Notify,
    dropped: AtomicUsize,
    #[turbo_tasks(unsafe_ignore)]
    dropped_notify: Notify,
    released: AtomicBool,
    #[turbo_tasks(unsafe_ignore)]
    release: Notify,
}

impl ExecutionControl {
    fn new(block_from_generation: usize) -> Self {
        Self {
            block_from_generation,
            producer: std::sync::Mutex::new(None),
            started: AtomicUsize::new(0),
            non_emitting_started: AtomicUsize::new(0),
            emitted: AtomicUsize::new(0),
            suppress_emission: AtomicBool::new(false),
            progress_notify: Notify::new(),
            dropped: AtomicUsize::new(0),
            dropped_notify: Notify::new(),
            released: AtomicBool::new(false),
            release: Notify::new(),
        }
    }

    fn release_all(&self) {
        self.released.store(true, Ordering::Release);
        self.release.notify_waiters();
    }

    async fn wait_for_release(&self) {
        loop {
            let notified = self.release.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.released.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }

    async fn wait_for(counter: &AtomicUsize, notify: &Notify, count: usize) {
        loop {
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if counter.load(Ordering::Acquire) >= count {
                return;
            }
            notified.await;
        }
    }

    async fn wait_for_non_emitting(&self) {
        timeout(
            Duration::from_secs(10),
            Self::wait_for(&self.non_emitting_started, &self.progress_notify, 1),
        )
        .await
        .expect("non-emitting replacement did not start");
    }
    async fn wait_for_emitted(&self, count: usize) {
        timeout(
            Duration::from_secs(10),
            Self::wait_for(&self.emitted, &self.progress_notify, count),
        )
        .await
        .expect("producer did not emit");
    }
    async fn wait_for_dropped(&self, count: usize) {
        timeout(
            Duration::from_secs(10),
            Self::wait_for(&self.dropped, &self.dropped_notify, count),
        )
        .await
        .expect("producer was not dropped");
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

async fn run_collectible_producer(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<()>> {
    let should_emit =
        *input.await?.state.get() != 0 && !control.suppress_emission.load(Ordering::Acquire);
    let generation = control.started.fetch_add(1, Ordering::AcqRel);
    if !should_emit {
        control.non_emitting_started.fetch_add(1, Ordering::Release);
    }
    control.progress_notify.notify_waiters();
    let _drop_guard = ExecutionDropGuard {
        control: control.clone(),
    };

    if should_emit {
        let collectible: ResolvedVc<Box<dyn ValueToString>> =
            ResolvedVc::upcast(TestCollectible.resolved_cell());
        emit(collectible);
        control.emitted.fetch_add(1, Ordering::Release);
        control.progress_notify.notify_waiters();
    }

    if generation >= control.block_from_generation {
        control.wait_for_release().await;
    }

    Ok(Vc::cell(()))
}

#[turbo_tasks::function(operation, root)]
async fn collectible_producer(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<()>> {
    run_collectible_producer(input, control).await
}

#[turbo_tasks::function]
async fn non_root_collectible_producer(
    input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<()>> {
    run_collectible_producer(input, control).await
}

#[turbo_tasks::function(operation, root)]
async fn conditional_parent(
    selector: ResolvedVc<ChangingInput>,
    producer_input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<u32>> {
    let selected = *selector.await?.state.get();
    if selected == 0 {
        let producer = collectible_producer(producer_input, control.clone());
        *control.producer.lock().unwrap() = Some(producer);
        // Connect speculatively, but let this parent finish. It can then be invalidated and
        // drop the child without needing invalidation-triggered abortion of the parent itself.
        let _ = producer.connect();
        return Ok(Vc::cell(0));
    }
    Ok(Vc::cell(0))
}

#[turbo_tasks::function(operation, root)]
async fn collectible_observer(
    producer_input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<u32>> {
    let collectibles =
        collectible_producer(producer_input, control).peek_collectibles::<Box<dyn ValueToString>>();
    Ok(Vc::cell(collectibles.len() as u32))
}

#[turbo_tasks::function(operation, root)]
async fn conditional_non_root_parent(
    selector: ResolvedVc<ChangingInput>,
    producer_input: ResolvedVc<ChangingInput>,
    control: TransientInstance<ExecutionControl>,
) -> Result<Vc<()>> {
    if *selector.await?.state.get() == 0 {
        let _ = non_root_collectible_producer(*producer_input, control);
    }
    Ok(Vc::cell(()))
}

/// A collectible published only by an execution that is later aborted must not be reported by a
/// strongly-consistent replacement root.
async fn first_execution_rollback(invalidate: bool) {
    let (tt, _dir) = create_tt(if invalidate {
        "invalidated_first_execution_does_not_report_collectible"
    } else {
        "aborted_first_execution_does_not_report_collectible"
    });
    turbo_tasks::run_once(tt.clone(), {
        async move {
            let selector = ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            });
            let selector_vc = ReadRef::resolved_cell(selector.clone());
            let producer_input = ReadRef::new_owned(ChangingInput {
                state: State::new(1),
            });
            let producer_input_vc = ReadRef::resolved_cell(producer_input.clone());
            let control = TransientInstance::new(ExecutionControl::new(0));
            let parent = conditional_parent(selector_vc, producer_input_vc, control.clone());

            let _ = parent.connect();
            control.wait_for_emitted(1).await;
            // Make the replacement non-emitting before requesting interruption.
            control.suppress_emission.store(true, Ordering::Release);
            if invalidate {
                producer_input.state.set(2);
            } else {
                selector.state.set(1);
                // Read after invalidation to drive the completed parent's disconnection.
                parent.read_strongly_consistent().await?;
            }
            control.wait_for_dropped(1).await;

            let producer = collectible_producer(producer_input_vc, control.clone());
            // The first read schedules the dirty producer. Starting its replacement proves the
            // abort callback (including rollback) finished; waiting only for the old future's Drop
            // is racy.
            let _ = producer.peek_collectibles::<Box<dyn ValueToString>>();
            control.wait_for_non_emitting().await;
            assert!(
                producer
                    .peek_collectibles::<Box<dyn ValueToString>>()
                    .is_empty(),
                "an aborted generation reported a collectible"
            );

            // Let the non-emitting replacement finish, then verify through a strongly-consistent
            // root.
            control.release_all();
            assert_eq!(
                *collectible_observer(producer_input_vc, control.clone())
                    .read_strongly_consistent()
                    .await?,
                0,
                "a completed replacement reported the aborted generation's collectible"
            );
            anyhow::Ok(())
        }
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aborted_first_execution_does_not_report_collectible() {
    first_execution_rollback(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalidated_first_execution_does_not_report_collectible() {
    first_execution_rollback(true).await;
}

/// Rollback of an aborted non-root emitter must bypass the user-facing rule that only root tasks
/// may explicitly remove collectibles.
///
/// The emptiness assertion below is weak on its own — a disconnected child stops propagating
/// collectibles to its parent either way. The load-bearing part of this test is that the rollback
/// runs at all: routing it through the user-level entry point instead panics with "Removing
/// collectibles from non-root task".
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aborted_non_root_execution_does_not_report_collectible() {
    let (tt, _dir) = create_tt("aborted_non_root_execution_does_not_report_collectible");
    turbo_tasks::run_once(tt.clone(), {
        async move {
            let selector = ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            });
            let selector_vc = ReadRef::resolved_cell(selector.clone());
            let producer_input = ReadRef::new_owned(ChangingInput {
                state: State::new(1),
            });
            let producer_input_vc = ReadRef::resolved_cell(producer_input.clone());
            let control = TransientInstance::new(ExecutionControl::new(0));
            let parent =
                conditional_non_root_parent(selector_vc, producer_input_vc, control.clone());

            let _ = parent.connect();
            control.wait_for_emitted(1).await;
            control.suppress_emission.store(true, Ordering::Release);
            selector.state.set(1);
            parent.read_strongly_consistent().await?;
            control.wait_for_dropped(1).await;

            assert!(
                parent
                    .peek_collectibles::<Box<dyn ValueToString>>()
                    .is_empty(),
                "a non-root aborted generation reported a collectible"
            );

            control.release_all();
            anyhow::Ok(())
        }
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Aborting a recomputation must preserve the collectible published by the last completed
/// generation, including when the aborted generation re-emitted that same collectible.
async fn recomputation_rollback(invalidate: bool) {
    let (tt, _persistence_dir) = create_tt(if invalidate {
        "invalidated_recomputation_preserves_completed_collectible"
    } else {
        "aborted_recomputation_preserves_completed_collectible"
    });
    let control = TransientInstance::new(ExecutionControl::new(1));

    turbo_tasks::run_once(tt.clone(), {
        let tt = tt.clone();
        let control = control.clone();
        async move {
            let producer_input = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(1),
            }));
            let selector = ReadRef::resolved_cell(ReadRef::new_owned(ChangingInput {
                state: State::new(0),
            }));
            let producer_input_vc = producer_input;
            let parent = conditional_parent(selector, producer_input_vc, control.clone());
            // Observe the initial producer only through this parent. A direct read would add
            // another live edge from the once-task and prevent selector changes from detaching it.
            parent.read_strongly_consistent().await?;
            let producer = control
                .producer
                .lock()
                .unwrap()
                .expect("producer not captured");
            let collectibles = tt.backend().read_task_collectibles(
                producer.task_id(),
                <Box<dyn ValueToString> as VcValueTrait>::get_trait_type_id(),
                None,
                &tt,
            );
            assert_eq!(collectibles.values().sum::<i32>(), 1);
            producer_input.await?.state.set(2);
            control.wait_for_emitted(2).await;
            control.suppress_emission.store(true, Ordering::Release);
            if invalidate {
                producer_input.await?.state.set(3);
            } else {
                selector.await?.state.set(1);
                parent.read_strongly_consistent().await?;
            }
            control.wait_for_dropped(2).await;
            let producer = collectible_producer(producer_input_vc, control.clone());
            let read_producer = producer.read_strongly_consistent();
            let abort_and_inspect = async {
                control.wait_for_non_emitting().await;

                let collectibles = tt.backend().read_task_collectibles(
                    producer.task_id(),
                    <Box<dyn ValueToString> as VcValueTrait>::get_trait_type_id(),
                    None,
                    &tt,
                );
                assert_eq!(
                    collectibles.values().sum::<i32>(),
                    1,
                    "aborting a recomputation removed the last completed collectible"
                );
                control.release_all();
                anyhow::Ok(())
            };
            tokio::try_join!(read_producer, abort_and_inspect)?;
            anyhow::Ok(())
        }
    })
    .await
    .unwrap();

    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aborted_recomputation_preserves_completed_collectible() {
    recomputation_rollback(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalidated_recomputation_preserves_completed_collectible() {
    recomputation_rollback(true).await;
}
