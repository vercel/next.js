#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Tests for keyed cell dependencies with many readers of one keyed cell: invalidation stays
//! correct while dependency edges are registered, reused, cleaned up and invalidated
//! concurrently.

mod util;

use std::{
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::Duration,
};

use anyhow::Result;
use rustc_hash::FxHashMap;
use tokio::sync::Notify;
use turbo_tasks::{
    OperationVc, ResolvedVc, State, TaskId, TransientInstance, TryJoinIterExt, TurboTasks, Vc,
};
use turbo_tasks_backend::TurboTasksBackend;

use crate::util::create_tt_with_workers;

/// Reader executions, per test (tests run concurrently in one process).
static EXECUTIONS: [AtomicU64; 16] = [const { AtomicU64::new(0) }; 16];

fn executions(test: u32) -> u64 {
    EXECUTIONS[test as usize].load(Ordering::SeqCst)
}

#[turbo_tasks::value]
struct Inputs {
    /// Added to every value of the read keys.
    values: State<u32>,
    /// Added to the value of key 0 only.
    one: State<u32>,
    /// The value of the key no reader reads.
    unread: State<u32>,
    /// Readers read keys `(shift % 2) * m .. (shift % 2) * m + m`.
    shift: State<u32>,
    /// Whether `maybe_readers` executes the readers at all.
    enabled: State<bool>,
}

#[turbo_tasks::function(operation, root)]
fn create_inputs(test: u32) -> Vc<Inputs> {
    let _ = test;
    Inputs {
        values: State::new(0),
        one: State::new(0),
        unread: State::new(0),
        shift: State::new(0),
        enabled: State::new(true),
    }
    .cell()
}

#[turbo_tasks::value(transparent, cell = "keyed")]
struct Map(FxHashMap<u32, u32>);

/// Keys `0 .. 2 * m` have the value `values + key` (plus `one` for key 0), the key `2 * m` (read by
/// no reader) has the value `unread`.
#[turbo_tasks::function]
async fn make_map(inputs: ResolvedVc<Inputs>, m: u32) -> Result<Vc<Map>> {
    let inputs = inputs.await?;
    let values = *inputs.values.get();
    let mut map: FxHashMap<u32, u32> = (0..2 * m).map(|key| (key, values + key)).collect();
    *map.get_mut(&0).unwrap() += *inputs.one.get();
    map.insert(2 * m, *inputs.unread.get());
    Ok(Vc::cell(map))
}

/// The id of the task owning the map cell, as a `u32`.
#[turbo_tasks::function(operation, root)]
async fn map_task_id(inputs: ResolvedVc<Inputs>, m: u32) -> Result<Vc<u32>> {
    let map = make_map(*inputs, m).resolve().await?;
    Ok(Vc::cell(
        *Vc::into_raw(map)
            .try_get_task_id()
            .expect("a resolved Vc is backed by a task"),
    ))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// One `keyed_reader()`, then synchronous `get`s.
    KeyedReader = 0,
    /// One `Vc::get` (keyed read) per key.
    Get = 1,
}

#[turbo_tasks::function]
async fn reader(
    map: ResolvedVc<Map>,
    inputs: ResolvedVc<Inputs>,
    test: u32,
    index: u32,
    m: u32,
    mode: u8,
) -> Result<Vc<u64>> {
    let _ = index;
    EXECUTIONS[test as usize].fetch_add(1, Ordering::SeqCst);
    let first = (*inputs.await?.shift.get() % 2) * m;
    let mut sum = 0u64;
    if mode == Mode::KeyedReader as u8 {
        let map = map.keyed_reader().await?;
        for key in first..first + m {
            sum += *map.get(&key).unwrap() as u64;
        }
    } else {
        for key in first..first + m {
            sum += *map.get(&key).await?.unwrap() as u64;
        }
    }
    Ok(Vc::cell(sum))
}

#[turbo_tasks::function(operation, root)]
async fn readers(
    inputs: ResolvedVc<Inputs>,
    test: u32,
    n: u32,
    m: u32,
    mode: u8,
) -> Result<Vc<u64>> {
    Ok(readers_sum(*inputs, test, n, m, mode))
}

#[turbo_tasks::function]
async fn readers_sum(
    inputs: ResolvedVc<Inputs>,
    test: u32,
    n: u32,
    m: u32,
    mode: u8,
) -> Result<Vc<u64>> {
    let map = make_map(*inputs, m).to_resolved().await?;
    let sums = (0..n)
        .map(|index| reader(*map, *inputs, test, index, m, mode))
        .try_join()
        .await?;
    Ok(Vc::cell(sums.iter().map(|sum| **sum).sum()))
}

/// A transient reader of keys `0 .. m`, like `reader` with `shift == 0` and `Mode::KeyedReader`.
/// It doesn't read the `State`s directly (a persistent `State` can't be persisted with a transient
/// reader).
#[turbo_tasks::function]
async fn transient_reader(
    map: ResolvedVc<Map>,
    test: u32,
    index: u32,
    m: u32,
    marker: TransientInstance<()>,
) -> Result<Vc<u64>> {
    let _ = (index, marker);
    EXECUTIONS[test as usize].fetch_add(1, Ordering::SeqCst);
    let map = map.keyed_reader().await?;
    let mut sum = 0u64;
    for key in 0..m {
        sum += *map.get(&key).unwrap() as u64;
    }
    Ok(Vc::cell(sum))
}

/// `n` transient readers of the same keys as `readers`.
#[turbo_tasks::function(root)]
async fn transient_readers(
    inputs: ResolvedVc<Inputs>,
    test: u32,
    n: u32,
    m: u32,
    marker: TransientInstance<()>,
) -> Result<Vc<u64>> {
    let map = make_map(*inputs, m).to_resolved().await?;
    let sums = (0..n)
        .map(|index| transient_reader(*map, test, index, m, marker.clone()))
        .try_join()
        .await?;
    Ok(Vc::cell(sums.iter().map(|sum| **sum).sum()))
}

/// Like `readers`, but only executes the readers while `enabled` is set. The map is always
/// computed (it stays in the graph when the readers leave it).
#[turbo_tasks::function(operation, root)]
async fn maybe_readers(
    inputs: ResolvedVc<Inputs>,
    test: u32,
    n: u32,
    m: u32,
    mode: u8,
) -> Result<Vc<u64>> {
    let len = make_map(*inputs, m).await?.len() as u64;
    if *inputs.await?.enabled.get() {
        Ok(readers_sum(*inputs, test, n, m, mode))
    } else {
        Ok(Vc::cell(len))
    }
}

/// The sum `readers` returns for the given input values (`one == 0`).
fn expected(n: u32, m: u32, values: u32, shift: u32) -> u64 {
    expected_with_one(n, m, values, 0, shift)
}

/// The sum `readers` returns for the given input values.
fn expected_with_one(n: u32, m: u32, values: u32, one: u32, shift: u32) -> u64 {
    let first = (shift % 2) * m;
    let mut per_reader: u64 = (first..first + m).map(|key| (values + key) as u64).sum();
    if first == 0 {
        per_reader += one as u64;
    }
    n as u64 * per_reader
}

/// Many readers of one keyed cell register (or refine) their keyed dependencies while the cell
/// keeps changing (and invalidating them) concurrently. Afterwards every reader must still depend
/// on its keys: one more change must re-execute all of them and produce the new sum.
async fn check_registration_concurrent_with_changes(test: u32, mode: Mode, name: &str) {
    let (n, m) = (64, 128);
    let (tt, _dir) = create_tt_with_workers(name, 8);
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(test);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, test, n, m, mode as u8);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 0, 0)
        );

        // Change the values while the readers re-execute (and register their dependencies).
        let change = async {
            for value in 1..=100 {
                inputs.values.set(value);
                tokio::time::sleep(Duration::from_micros(200)).await;
            }
        };
        let read = async {
            for _ in 0..20 {
                let _ = root.read_strongly_consistent().await?;
            }
            anyhow::Ok(())
        };
        let ((), read) = tokio::join!(change, read);
        read?;
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 100, 0)
        );

        // Every reader still depends on its keys.
        let before = executions(test);
        inputs.values.set(1000);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 1000, 0)
        );
        assert_eq!(executions(test) - before, n as u64);
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_reader_refinement_concurrent_with_changes() {
    check_registration_concurrent_with_changes(
        0,
        Mode::KeyedReader,
        "keyed_reader_refinement_concurrent_with_changes",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_get_registration_concurrent_with_changes() {
    check_registration_concurrent_with_changes(
        1,
        Mode::Get,
        "keyed_get_registration_concurrent_with_changes",
    )
    .await;
}

/// Readers re-execute and read the same keys again, which reuses the existing dependency edges.
/// Afterwards they still depend on exactly these keys: a change of a read key re-executes them, a
/// change of an unread key doesn't, and the owner holds one dependent per edge.
async fn check_reexecution_reuses_edges(test: u32, mode: Mode, name: &str) {
    let (n, m) = (16, 32);
    let (tt, _dir) = create_tt_with_workers(name, 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(test);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, test, n, m, mode as u8);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 0, 0)
        );
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        let edges = (n * m) as usize;
        assert_eq!(
            tt2.backend()
                .keyed_cell_dependents_count_for_testing(owner, &tt2),
            edges
        );

        for values in 1..=3 {
            // All values change: every reader re-executes and reads the same keys again.
            let before = executions(test);
            inputs.values.set(values);
            assert_eq!(
                *root.read_strongly_consistent().await?,
                expected(n, m, values, 0)
            );
            assert_eq!(executions(test) - before, n as u64);
            assert_eq!(
                tt2.backend()
                    .keyed_cell_dependents_count_for_testing(owner, &tt2),
                edges
            );
        }

        // A read key changes: every reader depends on it.
        let before = executions(test);
        inputs.one.set(7);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected_with_one(n, m, 3, 7, 0)
        );
        assert_eq!(executions(test) - before, n as u64);

        // An unread key changes: no reader depends on it.
        let before = executions(test);
        inputs.unread.set(1);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected_with_one(n, m, 3, 7, 0)
        );
        assert_eq!(executions(test) - before, 0);
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_reader_reexecution_reuses_edges() {
    check_reexecution_reuses_edges(
        2,
        Mode::KeyedReader,
        "keyed_reader_reexecution_reuses_edges",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_get_reexecution_reuses_edges() {
    check_reexecution_reuses_edges(3, Mode::Get, "keyed_get_reexecution_reuses_edges").await;
}

/// Readers switch to a different key range, so all their old keyed dependency edges are cleaned
/// up and replaced. Afterwards they depend on exactly the new keys.
async fn check_key_switch_cleans_up_edges(test: u32, mode: Mode, name: &str) {
    let (n, m) = (16, 32);
    let (tt, _dir) = create_tt_with_workers(name, 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(test);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, test, n, m, mode as u8);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 0, 0)
        );
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        let edges = (n * m) as usize;

        for shift in 1..=3 {
            let before = executions(test);
            inputs.shift.set(shift);
            assert_eq!(
                *root.read_strongly_consistent().await?,
                expected(n, m, 0, shift)
            );
            assert_eq!(executions(test) - before, n as u64);
            // The old edges are gone, only the new ones remain.
            assert_eq!(
                tt2.backend()
                    .keyed_cell_dependents_count_for_testing(owner, &tt2),
                edges
            );
        }

        // Key 0 is no longer read (`shift` is odd).
        let before = executions(test);
        inputs.one.set(7);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 0, 3)
        );
        assert_eq!(executions(test) - before, 0);

        // The new keys are read.
        let before = executions(test);
        inputs.values.set(5);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 5, 3)
        );
        assert_eq!(executions(test) - before, n as u64);
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_reader_key_switch_cleans_up_edges() {
    check_key_switch_cleans_up_edges(
        4,
        Mode::KeyedReader,
        "keyed_reader_key_switch_cleans_up_edges",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_get_key_switch_cleans_up_edges() {
    check_key_switch_cleans_up_edges(5, Mode::Get, "keyed_get_key_switch_cleans_up_edges").await;
}

/// Readers leave the graph and are collected by the GC while the cell's owner stays. Collecting
/// them removes their keyed dependency edges from the owner, and changing the formerly read keys
/// afterwards doesn't touch (or execute) them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_readers_collected_by_gc_remove_their_edges() {
    const TEST: u32 = 6;
    let (n, m) = (16, 32);
    let (tt, _dir) = create_tt_with_workers("keyed_readers_collected_by_gc_remove_their_edges", 4);
    let tt2 = tt.clone();
    let owner = turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = maybe_readers(inputs_vc, TEST, n, m, Mode::KeyedReader as u8);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 0, 0)
        );
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        assert_eq!(
            tt2.backend()
                .keyed_cell_dependents_count_for_testing(owner, &tt2),
            (n * m) as usize
        );
        // The readers leave the graph.
        inputs.enabled.set(false);
        assert_eq!(*root.read_strongly_consistent().await?, (2 * m + 1) as u64);
        anyhow::Ok(owner)
    })
    .await
    .unwrap();

    let collected = tt.backend().gc_for_testing(&tt);
    assert!(collected >= n as usize, "collected {collected} tasks");
    assert_eq!(
        tt.backend()
            .keyed_cell_dependents_count_for_testing(owner, &tt),
        0
    );

    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let before = executions(TEST);
        inputs.one.set(7);
        inputs.values.set(3);
        let root = maybe_readers(inputs_vc, TEST, n, m, Mode::KeyedReader as u8);
        assert_eq!(*root.read_strongly_consistent().await?, (2 * m + 1) as u64);
        assert_eq!(executions(TEST) - before, 0);
        assert_eq!(
            tt2.backend()
                .keyed_cell_dependents_count_for_testing(owner, &tt2),
            0
        );
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

// The following tests use enough readers and keys (`n * m` edges) for `update_cell` to find the
// dependents of a sparse keyed change through a lookup of the owner's keyed dependents, which it
// builds on the second sparse keyed change of a set that didn't change in between.

/// More hashed keyed dependents (1536) than `update_cell` scans without a lookup. A change of up
/// to 139 keys is sparse (`changed keys * ceil(log2(1536)) < 1536`): changing `unread` or `one`
/// (one key) is, changing `values` (all `2 * m + 1` keys) isn't.
const LOOKUP_N: u32 = 16;
const LOOKUP_M: u32 = 96;

/// Asserts whether `update_cell` has a lookup of the owner's keyed dependents built. With the
/// `task_dirty_cause` feature it never builds one (to keep the order of the collected keys), so
/// only the absence is checked.
fn assert_lookup_built(
    tt: &TurboTasks<TurboTasksBackend>,
    owner: TaskId,
    expected: bool,
    step: &str,
) {
    let built = tt
        .backend()
        .keyed_cell_dependents_lookup_built_for_testing(owner);
    if cfg!(feature = "task_dirty_cause") {
        assert!(!built, "{step}: no lookup with task_dirty_cause");
    } else {
        assert_eq!(built, expected, "{step}");
    }
}

/// Persistent and transient readers depend on the same keys of a persistent cell, whose owner is
/// evicted (transient dependents can't be persisted, so they must survive the eviction in memory)
/// and restored. Afterwards both still depend on exactly their keys, also when found through a
/// lookup.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_dependents_survive_eviction_of_owner() {
    const TEST: u32 = 7;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_dependents_survive_eviction_of_owner", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let persistent = readers(inputs_vc, TEST, n, m, Mode::KeyedReader as u8);
        let transient = transient_readers(*inputs_vc, TEST, n, m, TransientInstance::new(()));
        let check = async |values: u32, one: u32, reruns: u64| -> Result<()> {
            let before = executions(TEST);
            let expected = expected_with_one(n, m, values, one, 0);
            assert_eq!(*persistent.read_strongly_consistent().await?, expected);
            assert_eq!(*transient.strongly_consistent().await?, expected);
            assert_eq!(executions(TEST) - before, reruns);
            Ok(())
        };
        check(0, 0, 2 * n as u64).await?;

        let evict = || {
            let outcome = tt2.backend().snapshot_and_evict_for_testing(&tt2);
            assert!(outcome.had_new_data);
        };

        // A read key changes: all readers re-execute.
        evict();
        inputs.one.set(7);
        check(0, 7, 2 * n as u64).await?;

        // An unread key changes: no reader re-executes. (Each eviction drops the owner's lookup
        // state, so these changes scan.)
        for unread in 1..=2 {
            evict();
            inputs.unread.set(unread);
            check(0, 7, 0).await?;
        }

        // All keys change: all readers re-execute.
        evict();
        inputs.values.set(3);
        check(3, 7, 2 * n as u64).await?;

        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        assert_eq!(
            tt2.backend()
                .keyed_cell_dependents_count_for_testing(owner, &tt2),
            (2 * n * m) as usize
        );

        // Without evictions, the second sparse change builds a lookup, which finds the persistent
        // and the transient dependents.
        inputs.unread.set(3);
        check(3, 7, 0).await?;
        inputs.unread.set(4);
        check(3, 7, 0).await?;
        assert_lookup_built(&tt2, owner, true, "after two sparse changes");
        inputs.one.set(8);
        check(3, 8, 2 * n as u64).await?;
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Changes the `unread` key, `one` (key 0) or all `values` and checks the sum and the number of
/// re-executed readers.
struct LookupCheck<'a> {
    test: u32,
    n: u32,
    m: u32,
    inputs: &'a Inputs,
    root: OperationVc<u64>,
    shift: u32,
    values: u32,
    one: u32,
    unread: u32,
}

impl LookupCheck<'_> {
    async fn check(&self, reruns: u64, before: u64) -> Result<()> {
        assert_eq!(
            *self.root.read_strongly_consistent().await?,
            expected_with_one(self.n, self.m, self.values, self.one, self.shift)
        );
        assert_eq!(executions(self.test) - before, reruns);
        Ok(())
    }

    async fn change_unread(&mut self) -> Result<()> {
        let before = executions(self.test);
        self.unread += 1;
        self.inputs.unread.set(self.unread);
        self.check(0, before).await
    }

    /// Key 0, read by all readers while `shift` is even, and by none while it is odd.
    async fn change_one(&mut self) -> Result<()> {
        let before = executions(self.test);
        self.one += 1;
        self.inputs.one.set(self.one);
        let reruns = if self.shift.is_multiple_of(2) {
            self.n as u64
        } else {
            0
        };
        self.check(reruns, before).await
    }

    async fn change_values(&mut self) -> Result<()> {
        let before = executions(self.test);
        self.values += 1;
        self.inputs.values.set(self.values);
        self.check(self.n as u64, before).await
    }

    /// Switches the readers to the other half of the keys: all readers re-execute.
    async fn change_shift(&mut self) -> Result<()> {
        let before = executions(self.test);
        self.shift += 1;
        self.inputs.shift.set(self.shift);
        self.check(self.n as u64, before).await
    }
}

/// The first sparse keyed change of a large, unchanged set scans it, the second builds a lookup,
/// and later ones (also those that re-execute readers on the same keys) reuse it. A dense change
/// scans and keeps it. Every change re-executes exactly the readers of the changed keys.
async fn check_lookup_built_and_reused(test: u32, mode: Mode, name: &str) {
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers(name, 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(test);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, test, n, m, mode as u8);
        let mut c = LookupCheck {
            test,
            n,
            m,
            inputs: &inputs,
            root,
            shift: 0,
            values: 0,
            one: 0,
            unread: 0,
        };
        c.check(n as u64, 0).await?;
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        let built = |expected, step| assert_lookup_built(&tt2, owner, expected, step);
        built(false, "initial");

        c.change_unread().await?;
        built(false, "the first sparse change scans");
        c.change_unread().await?;
        built(true, "the second sparse change builds the lookup");
        c.change_unread().await?;
        built(true, "reused");

        // Re-executed readers read the same keys again, which doesn't change the set.
        c.change_one().await?;
        built(true, "sparse change re-executing readers");
        c.change_values().await?;
        built(true, "a dense change keeps the lookup");
        c.change_one().await?;
        c.change_unread().await?;
        built(true, "reused after a dense change");
        assert_eq!(
            tt2.backend()
                .keyed_cell_dependents_count_for_testing(owner, &tt2),
            (n * m) as usize
        );
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_reader_lookup_built_and_reused() {
    check_lookup_built_and_reused(8, Mode::KeyedReader, "keyed_reader_lookup_built_and_reused")
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_get_lookup_built_and_reused() {
    check_lookup_built_and_reused(9, Mode::Get, "keyed_get_lookup_built_and_reused").await;
}

/// Readers switch to other keys after the lookup was built. Their new edges drop it, so later
/// changes find exactly the readers of the new keys: a change of a formerly read key re-executes
/// none of them, even once the lookup is rebuilt.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_lookup_dropped_when_dependents_change() {
    const TEST: u32 = 10;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_lookup_dropped_when_dependents_change", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, n, m, Mode::KeyedReader as u8);
        let mut c = LookupCheck {
            test: TEST,
            n,
            m,
            inputs: &inputs,
            root,
            shift: 0,
            values: 0,
            one: 0,
            unread: 0,
        };
        c.check(n as u64, 0).await?;
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        let built = |expected, step| assert_lookup_built(&tt2, owner, expected, step);
        c.change_unread().await?;
        c.change_unread().await?;
        built(true, "built");

        for _ in 0..2 {
            // The readers' old edges are removed and new ones added, which drops the lookup.
            c.change_shift().await?;
            built(false, "changed dependents drop the lookup");
            assert_eq!(
                tt2.backend()
                    .keyed_cell_dependents_count_for_testing(owner, &tt2),
                (n * m) as usize
            );
            // Scan, then build.
            c.change_one().await?;
            built(false, "scan after the change");
            c.change_one().await?;
            built(true, "rebuilt");
            // Reuse.
            c.change_unread().await?;
            c.change_one().await?;
            c.change_values().await?;
            built(true, "reused");
        }
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Evicting the owner drops its lookup. After the owner is restored, sparse keyed changes scan and
/// rebuild it, and still re-execute exactly the readers of the changed keys.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_lookup_dropped_on_eviction() {
    const TEST: u32 = 11;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_lookup_dropped_on_eviction", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, n, m, Mode::Get as u8);
        let mut c = LookupCheck {
            test: TEST,
            n,
            m,
            inputs: &inputs,
            root,
            shift: 0,
            values: 0,
            one: 0,
            unread: 0,
        };
        c.check(n as u64, 0).await?;
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        let built = |expected, step| assert_lookup_built(&tt2, owner, expected, step);

        for _ in 0..2 {
            c.change_unread().await?;
            c.change_unread().await?;
            built(true, "built");

            let outcome = tt2.backend().snapshot_and_evict_for_testing(&tt2);
            assert!(outcome.had_new_data);
            built(false, "evicting the owner's data drops the lookup");

            c.change_one().await?;
            built(false, "the first sparse change after the restore scans");
            c.change_one().await?;
            built(true, "rebuilt");
            c.change_values().await?;
            c.change_unread().await?;
        }
        assert_eq!(
            tt2.backend()
                .keyed_cell_dependents_count_for_testing(owner, &tt2),
            (n * m) as usize
        );
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// A dense keyed change (too many changed keys for the lookup to pay off) scans without recording
/// it: the next sparse change is still the first one and scans, so only the one after builds. A
/// dense change with a built lookup scans and keeps it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_lookup_not_used_for_dense_changes() {
    const TEST: u32 = 12;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_lookup_not_used_for_dense_changes", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, n, m, Mode::KeyedReader as u8);
        let mut c = LookupCheck {
            test: TEST,
            n,
            m,
            inputs: &inputs,
            root,
            shift: 0,
            values: 0,
            one: 0,
            unread: 0,
        };
        c.check(n as u64, 0).await?;
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        let built = |expected, step| assert_lookup_built(&tt2, owner, expected, step);

        c.change_values().await?;
        c.change_values().await?;
        built(false, "dense changes don't build a lookup");
        c.change_unread().await?;
        built(false, "dense changes don't count as a scan");
        c.change_unread().await?;
        built(true, "the second sparse change builds the lookup");
        c.change_values().await?;
        built(true, "a dense change keeps the lookup");
        c.change_one().await?;
        built(true, "reused");
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Only adding keyed dependents (a new reader joins) drops the lookup.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_lookup_dropped_when_dependents_are_added() {
    const TEST: u32 = 13;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_lookup_dropped_when_dependents_are_added", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, n, m, Mode::KeyedReader as u8);
        let mut c = LookupCheck {
            test: TEST,
            n,
            m,
            inputs: &inputs,
            root,
            shift: 0,
            values: 0,
            one: 0,
            unread: 0,
        };
        c.check(n as u64, 0).await?;
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        let built = |expected, step| assert_lookup_built(&tt2, owner, expected, step);
        c.change_unread().await?;
        c.change_unread().await?;
        built(true, "built");

        // A second root with one more reader: the first `n` readers are the same tasks, so only the
        // new reader adds edges, and none are removed.
        let before = executions(TEST);
        let more = readers(inputs_vc, TEST, n + 1, m, Mode::KeyedReader as u8);
        assert_eq!(
            *more.read_strongly_consistent().await?,
            expected(n + 1, m, 0, 0)
        );
        assert_eq!(executions(TEST) - before, 1);
        assert_eq!(
            tt2.backend()
                .keyed_cell_dependents_count_for_testing(owner, &tt2),
            ((n + 1) * m) as usize
        );
        built(false, "added dependents drop the lookup");

        // A change of key 0 re-executes all `n + 1` readers, scanning and then through a rebuilt
        // lookup.
        for one in 1..=2 {
            let before = executions(TEST);
            inputs.one.set(one);
            assert_eq!(
                *more.read_strongly_consistent().await?,
                expected_with_one(n + 1, m, 0, one, 0)
            );
            assert_eq!(executions(TEST) - before, (n + 1) as u64);
        }
        built(true, "rebuilt");
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Only removing keyed dependents (readers collected by the GC) drops the lookup.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_lookup_dropped_when_dependents_are_removed() {
    const TEST: u32 = 14;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_lookup_dropped_when_dependents_are_removed", 4);
    let tt2 = tt.clone();
    let owner = turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = maybe_readers(inputs_vc, TEST, n, m, Mode::KeyedReader as u8);
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 0, 0)
        );
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        for unread in 1..=2 {
            let before = executions(TEST);
            inputs.unread.set(unread);
            assert_eq!(
                *root.read_strongly_consistent().await?,
                expected(n, m, 0, 0)
            );
            assert_eq!(executions(TEST) - before, 0);
        }
        assert_lookup_built(&tt2, owner, true, "built");
        // The readers leave the graph, but keep their edges until they are collected.
        inputs.enabled.set(false);
        assert_eq!(*root.read_strongly_consistent().await?, (2 * m + 1) as u64);
        assert_lookup_built(&tt2, owner, true, "readers not collected yet");
        anyhow::Ok(owner)
    })
    .await
    .unwrap();

    let collected = tt.backend().gc_for_testing(&tt);
    assert!(collected >= n as usize, "collected {collected} tasks");
    assert_eq!(
        tt.backend()
            .keyed_cell_dependents_count_for_testing(owner, &tt),
        0
    );
    assert_lookup_built(&tt, owner, false, "removed dependents drop the lookup");
    tt.stop_and_wait().await;
}

/// Notified when `blocking_reader` holds its `KeyedReadRef` (a provisional dependency).
static BLOCKING_READER_STARTED: Notify = Notify::const_new();
/// Lets `blocking_reader` finish its first execution.
static BLOCKING_READER_RELEASE: Notify = Notify::const_new();
static BLOCKING_READER_BLOCKS: AtomicBool = AtomicBool::new(true);
/// Bounds each wait of the in-progress reader test, so a failure doesn't hang the test.
const BLOCKING_READER_TIMEOUT: Duration = Duration::from_secs(10);

/// Reads key 0 through a `keyed_reader()`. Its first execution waits for
/// `BLOCKING_READER_RELEASE` while holding the `KeyedReadRef`.
#[turbo_tasks::function]
async fn blocking_reader(map: ResolvedVc<Map>, test: u32) -> Result<Vc<u64>> {
    EXECUTIONS[test as usize].fetch_add(1, Ordering::SeqCst);
    let map = map.keyed_reader().await?;
    if BLOCKING_READER_BLOCKS.swap(false, Ordering::SeqCst) {
        BLOCKING_READER_STARTED.notify_one();
        tokio::time::timeout(BLOCKING_READER_TIMEOUT, BLOCKING_READER_RELEASE.notified())
            .await
            .map_err(|_| anyhow::anyhow!("blocking reader was not released"))?;
    }
    Ok(Vc::cell(*map.get(&0).unwrap() as u64))
}

#[turbo_tasks::function(operation, root)]
async fn blocking_reader_root(inputs: ResolvedVc<Inputs>, test: u32, m: u32) -> Result<Vc<u64>> {
    let map = make_map(*inputs, m).to_resolved().await?;
    Ok(blocking_reader(*map, test))
}

/// A sparse change found through the lookup still invalidates a reader whose `keyed_reader()`
/// read is in progress (a provisional dependent, which the lookup doesn't index).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_lookup_change_invalidates_in_progress_keyed_reader() {
    const TEST: u32 = 15;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers(
        "keyed_lookup_change_invalidates_in_progress_keyed_reader",
        4,
    );
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, n, m, Mode::Get as u8);
        let mut c = LookupCheck {
            test: TEST,
            n,
            m,
            inputs: &inputs,
            root,
            shift: 0,
            values: 0,
            one: 0,
            unread: 0,
        };
        c.check(n as u64, 0).await?;
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        c.change_unread().await?;
        c.change_unread().await?;
        assert_lookup_built(&tt2, owner, true, "built");

        let blocking = blocking_reader_root(inputs_vc, TEST, m);
        let read_blocking = blocking.read_strongly_consistent();
        let change = async {
            tokio::time::timeout(BLOCKING_READER_TIMEOUT, BLOCKING_READER_STARTED.notified())
                .await
                .map_err(|_| anyhow::anyhow!("blocking reader didn't start"))?;
            // Key 0 changes while the blocking reader holds its read. Release the reader whether
            // or not the change succeeds.
            let result = async {
                c.change_one().await?;
                assert_lookup_built(&tt2, owner, true, "the change used the lookup");
                anyhow::Ok(())
            }
            .await;
            BLOCKING_READER_RELEASE.notify_one();
            result
        };
        let before = executions(TEST);
        let (blocking_value, change) = tokio::time::timeout(3 * BLOCKING_READER_TIMEOUT, async {
            tokio::join!(read_blocking, change)
        })
        .await
        .map_err(|_| anyhow::anyhow!("in-progress reader test timed out"))?;
        change?;
        // The first execution read key 0 before the change, so it must be re-executed.
        assert_eq!(*blocking_value?, 1);
        assert_eq!(executions(TEST) - before, n as u64 + 2);
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}
