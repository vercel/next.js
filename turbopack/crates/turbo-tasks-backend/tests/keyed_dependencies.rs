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
use turbo_tasks::{OperationVc, ResolvedVc, State, TaskId, TryJoinIterExt, TurboTasks, Vc};
use turbo_tasks_backend::TurboTasksBackend;

use crate::util::create_tt_with_workers;

/// Reader executions, per test (tests run concurrently in one process).
static EXECUTIONS: [AtomicU64; 24] = [const { AtomicU64::new(0) }; 24];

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

// The following tests use enough readers and keys (`n * m` edges) for sparse keyed changes to
// switch the owner's keyed dependents (`cell_dependents_keyed`) to their sorted form, and look up
// the dependents of the changed keys there. The first sparse change since the set last changed
// scans and marks it, the second one converts it.

/// More hashed keyed dependents (1536) than `update_cell` scans in every case. A change of up to
/// 139 keys is sparse (`changed keys * ceil(log2(1536)) < 1536`): changing `unread` or `one` (one
/// key) is, changing `values` (all `2 * m + 1` keys) isn't.
const LOOKUP_N: u32 = 16;
const LOOKUP_M: u32 = 96;

/// The representation of the owner's keyed dependents after sparse keyed changes switched it.
const CONVERTED: &str = "sorted";

/// Asserts the representation (`"flat"`, `"hashed"` or [`CONVERTED`]) of the owner's keyed
/// dependents.
fn assert_repr(tt: &TurboTasks<TurboTasksBackend>, owner: TaskId, expected: &str, step: &str) {
    assert_eq!(
        tt.backend()
            .keyed_cell_dependents_repr_for_testing(owner, tt),
        Some(expected),
        "{step}"
    );
}

/// Asserts that the owner's keyed dependents are not converted (flat or hashed).
fn assert_unconverted(tt: &TurboTasks<TurboTasksBackend>, owner: TaskId, step: &str) {
    let repr = tt
        .backend()
        .keyed_cell_dependents_repr_for_testing(owner, tt);
    assert!(matches!(repr, Some("flat" | "hashed")), "{step}: {repr:?}");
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

impl<'a> LookupCheck<'a> {
    fn new(test: u32, inputs: &'a Inputs, root: OperationVc<u64>) -> Self {
        Self {
            test,
            n: LOOKUP_N,
            m: LOOKUP_M,
            inputs,
            root,
            shift: 0,
            values: 0,
            one: 0,
            unread: 0,
        }
    }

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

    /// Switches the readers to the other half of the keys: all readers re-execute, removing their
    /// old edges and adding new ones.
    async fn change_shift(&mut self) -> Result<()> {
        let before = executions(self.test);
        self.shift += 1;
        self.inputs.shift.set(self.shift);
        self.check(self.n as u64, before).await
    }
}

/// Dense changes scan and leave the set flat. The first sparse change scans and marks it, a dense
/// change keeps the mark, and the next sparse change switches it. It stays switched through dense
/// changes, re-executed readers and readers switching keys (removing and adding edges). Every
/// change re-executes exactly the readers of the changed keys.
async fn check_converted_on_sparse_change(test: u32, mode: Mode, name: &str) {
    let (tt, _dir) = create_tt_with_workers(name, 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(test);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, test, LOOKUP_N, LOOKUP_M, mode as u8);
        let mut c = LookupCheck::new(test, &inputs, root);
        c.check(LOOKUP_N as u64, 0).await?;
        let owner = TaskId::try_from(
            *map_task_id(inputs_vc, LOOKUP_M)
                .read_strongly_consistent()
                .await?,
        )?;
        let repr = |expected, step| assert_repr(&tt2, owner, expected, step);
        repr("flat", "registration pushes");
        c.change_values().await?;
        repr("flat", "a dense change scans");
        c.change_unread().await?;
        repr("flat", "the first sparse change scans");
        c.change_values().await?;
        repr("flat", "a dense change scans and keeps the mark");
        c.change_unread().await?;
        repr(CONVERTED, "the second sparse change converts");
        // Re-executed readers read the same keys again.
        c.change_one().await?;
        c.change_values().await?;
        c.change_unread().await?;
        repr(CONVERTED, "kept through dense changes and re-executions");
        for _ in 0..2 {
            c.change_shift().await?;
            repr(CONVERTED, "kept when readers switch keys");
            assert_eq!(
                tt2.backend()
                    .keyed_cell_dependents_count_for_testing(owner, &tt2),
                (LOOKUP_N * LOOKUP_M) as usize
            );
            // Key 0 is read in every other shift.
            c.change_one().await?;
            c.change_unread().await?;
            c.change_values().await?;
        }
        repr(CONVERTED, "still converted");
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_reader_converted_on_sparse_change() {
    check_converted_on_sparse_change(
        8,
        Mode::KeyedReader,
        "keyed_reader_converted_on_sparse_change",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_get_converted_on_sparse_change() {
    check_converted_on_sparse_change(9, Mode::Get, "keyed_get_converted_on_sparse_change").await;
}

/// Readers switching keys (removing and adding edges) between two sparse changes clear the mark
/// of the first one: the set is only switched after two more sparse changes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_mark_cleared_by_edge_change() {
    const TEST: u32 = 20;
    let (tt, _dir) = create_tt_with_workers("keyed_mark_cleared_by_edge_change", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, LOOKUP_N, LOOKUP_M, Mode::KeyedReader as u8);
        let mut c = LookupCheck::new(TEST, &inputs, root);
        c.check(LOOKUP_N as u64, 0).await?;
        let owner = TaskId::try_from(
            *map_task_id(inputs_vc, LOOKUP_M)
                .read_strongly_consistent()
                .await?,
        )?;
        for _ in 0..2 {
            c.change_unread().await?;
            assert_unconverted(&tt2, owner, "the first sparse change scans");
            c.change_shift().await?;
            assert_unconverted(&tt2, owner, "readers switching keys clear the mark");
        }
        c.change_unread().await?;
        assert_unconverted(&tt2, owner, "the first sparse change after the edge change");
        c.change_one().await?;
        assert_repr(&tt2, owner, CONVERTED, "the second sparse change converts");
        c.change_unread().await?;
        c.change_values().await?;
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Evicting the owner's data between two sparse changes clears the mark of the first one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_mark_cleared_by_eviction() {
    const TEST: u32 = 21;
    let (tt, _dir) = create_tt_with_workers("keyed_mark_cleared_by_eviction", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, LOOKUP_N, LOOKUP_M, Mode::Get as u8);
        let mut c = LookupCheck::new(TEST, &inputs, root);
        c.check(LOOKUP_N as u64, 0).await?;
        let owner = TaskId::try_from(
            *map_task_id(inputs_vc, LOOKUP_M)
                .read_strongly_consistent()
                .await?,
        )?;
        c.change_unread().await?;
        assert_unconverted(&tt2, owner, "the first sparse change scans");
        let outcome = tt2.backend().snapshot_and_evict_for_testing(&tt2);
        assert!(outcome.had_new_data);
        c.change_unread().await?;
        assert_unconverted(&tt2, owner, "eviction clears the mark");
        c.change_one().await?;
        assert_repr(&tt2, owner, CONVERTED, "the second sparse change converts");
        c.change_unread().await?;
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Shrinking the owner (as the eviction pass does for tasks it keeps in memory) keeps a sorted set
/// sorted, also when readers switched keys (unsorted elements) before, and invalidation stays
/// exact.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_converted_set_kept_by_shrinking() {
    const TEST: u32 = 10;
    let (tt, _dir) = create_tt_with_workers("keyed_converted_set_kept_by_shrinking", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, LOOKUP_N, LOOKUP_M, Mode::KeyedReader as u8);
        let mut c = LookupCheck::new(TEST, &inputs, root);
        c.check(LOOKUP_N as u64, 0).await?;
        let owner = TaskId::try_from(
            *map_task_id(inputs_vc, LOOKUP_M)
                .read_strongly_consistent()
                .await?,
        )?;
        let repr = |expected, step| assert_repr(&tt2, owner, expected, step);
        c.change_unread().await?;
        c.change_unread().await?;
        repr(CONVERTED, "converted");
        for _ in 0..2 {
            tt2.backend().shrink_task_for_testing(owner, &tt2);
            repr(CONVERTED, "shrinking keeps it sorted");
            c.change_one().await?;
            c.change_shift().await?;
            repr(CONVERTED, "kept when readers switch keys");
            tt2.backend().shrink_task_for_testing(owner, &tt2);
            repr(CONVERTED, "shrinking keeps it sorted");
            assert_eq!(
                tt2.backend()
                    .keyed_cell_dependents_count_for_testing(owner, &tt2),
                (LOOKUP_N * LOOKUP_M) as usize
            );
            c.change_one().await?;
            c.change_unread().await?;
            c.change_values().await?;
        }
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Evicting the owner's data and restoring it gives a flat set (decoding flattens), with all its
/// dependents. The next two sparse changes switch it again, and invalidation stays exact.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_converted_set_flattened_by_eviction() {
    const TEST: u32 = 11;
    let (tt, _dir) = create_tt_with_workers("keyed_converted_set_flattened_by_eviction", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, LOOKUP_N, LOOKUP_M, Mode::Get as u8);
        let mut c = LookupCheck::new(TEST, &inputs, root);
        c.check(LOOKUP_N as u64, 0).await?;
        let owner = TaskId::try_from(
            *map_task_id(inputs_vc, LOOKUP_M)
                .read_strongly_consistent()
                .await?,
        )?;
        let repr = |expected, step| assert_repr(&tt2, owner, expected, step);
        for _ in 0..2 {
            c.change_unread().await?;
            c.change_unread().await?;
            repr(CONVERTED, "converted");
            let outcome = tt2.backend().snapshot_and_evict_for_testing(&tt2);
            assert!(outcome.had_new_data);
            // The hook restores the owner's data.
            repr("flat", "restored flat");
            assert_eq!(
                tt2.backend()
                    .keyed_cell_dependents_count_for_testing(owner, &tt2),
                (LOOKUP_N * LOOKUP_M) as usize
            );
            c.change_one().await?;
            repr("flat", "the first sparse change after restoring scans");
            c.change_values().await?;
            c.change_unread().await?;
            repr(CONVERTED, "converted again");
        }
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Removing keyed dependents (readers collected by the GC) keeps the set converted.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_converted_set_dependents_removed() {
    const TEST: u32 = 12;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_converted_set_dependents_removed", 4);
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
        assert_repr(&tt2, owner, CONVERTED, "converted");

        // The readers leave the graph, but keep their edges until they are collected.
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
    assert_repr(&tt, owner, CONVERTED, "kept when dependents are removed");
    tt.stop_and_wait().await;
}

/// Adding keyed dependents (a new reader joins) keeps the set converted, and later changes find
/// all readers, including the new one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_converted_set_dependents_added() {
    const TEST: u32 = 19;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_converted_set_dependents_added", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, n, m, Mode::KeyedReader as u8);
        let mut c = LookupCheck::new(TEST, &inputs, root);
        c.check(n as u64, 0).await?;
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        c.change_unread().await?;
        c.change_unread().await?;
        assert_repr(&tt2, owner, CONVERTED, "converted");

        // A second root with one more reader: only the new reader adds edges.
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
        assert_repr(&tt2, owner, CONVERTED, "kept when a dependent is added");
        // A change of key 0 re-executes all `n + 1` readers.
        let before = executions(TEST);
        inputs.one.set(1);
        assert_eq!(
            *more.read_strongly_consistent().await?,
            expected_with_one(n + 1, m, 0, 1, 0)
        );
        assert_eq!(executions(TEST) - before, (n + 1) as u64);

        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

#[turbo_tasks::value]
struct TwoMaps {
    a: ResolvedVc<Map>,
    b: ResolvedVc<Map>,
}

/// Two cells of one task with the same keys `0 .. m`: `a` like `make_map` (key 0 includes `one`),
/// `b` without `one`.
#[turbo_tasks::function]
async fn make_two_maps(inputs: ResolvedVc<Inputs>, m: u32) -> Result<Vc<TwoMaps>> {
    let inputs = inputs.await?;
    let values = *inputs.values.get();
    let b: FxHashMap<u32, u32> = (0..m).map(|key| (key, values + key)).collect();
    let mut a = b.clone();
    *a.get_mut(&0).unwrap() += *inputs.one.get();
    Ok(TwoMaps {
        a: Vc::<Map>::cell(a).to_resolved().await?,
        b: Vc::<Map>::cell(b).to_resolved().await?,
    }
    .cell())
}

/// `n` readers of all keys of `a` (counted in `test`) and of `b` (counted in `test + 1`).
#[turbo_tasks::function(operation, root)]
async fn two_map_readers(inputs: ResolvedVc<Inputs>, test: u32, n: u32, m: u32) -> Result<Vc<u64>> {
    let maps = make_two_maps(*inputs, m).await?;
    let sums = (0..n)
        .flat_map(|index| {
            [
                reader(*maps.a, *inputs, test, index, m, Mode::Get as u8),
                reader(*maps.b, *inputs, test + 1, index, m, Mode::Get as u8),
            ]
        })
        .try_join()
        .await?;
    Ok(Vc::cell(sums.iter().map(|sum| **sum).sum()))
}

/// The id of the task owning both maps, as a `u32`.
#[turbo_tasks::function(operation, root)]
async fn two_maps_task_id(inputs: ResolvedVc<Inputs>, m: u32) -> Result<Vc<u32>> {
    let maps = make_two_maps(*inputs, m).resolve().await?;
    Ok(Vc::cell(
        *Vc::into_raw(maps)
            .try_get_task_id()
            .expect("a resolved Vc is backed by a task"),
    ))
}

/// A change of key 0 of one cell doesn't invalidate the readers of key 0 of another cell of the
/// same task, which are next to them in the converted set.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_converted_set_same_key_other_cell() {
    const TEST: u32 = 13;
    let (n, m) = (8, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_converted_set_same_key_other_cell", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = two_map_readers(inputs_vc, TEST, n, m);
        let expected = |values: u32, one: u32| {
            2 * expected_with_one(n, m, values, 0, 0) + n as u64 * one as u64
        };
        assert_eq!(*root.read_strongly_consistent().await?, expected(0, 0));
        let owner = TaskId::try_from(
            *two_maps_task_id(inputs_vc, m)
                .read_strongly_consistent()
                .await?,
        )?;
        assert_eq!(
            tt2.backend()
                .keyed_cell_dependents_count_for_testing(owner, &tt2),
            (2 * n * m) as usize
        );
        for one in 1..=3 {
            let (before_a, before_b) = (executions(TEST), executions(TEST + 1));
            inputs.one.set(one);
            assert_eq!(*root.read_strongly_consistent().await?, expected(0, one));
            assert_eq!(executions(TEST) - before_a, n as u64);
            assert_eq!(executions(TEST + 1) - before_b, 0);
            if one == 1 {
                assert_unconverted(&tt2, owner, "the first sparse change scans");
            } else {
                assert_repr(&tt2, owner, CONVERTED, "the second sparse change converts");
            }
        }
        // A dense change of both cells re-executes all readers.
        let (before_a, before_b) = (executions(TEST), executions(TEST + 1));
        inputs.values.set(1);
        assert_eq!(*root.read_strongly_consistent().await?, expected(1, 3));
        assert_eq!(executions(TEST) - before_a, n as u64);
        assert_eq!(executions(TEST + 1) - before_b, n as u64);
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}

/// Reads the whole map (a keyless dependency).
#[turbo_tasks::function]
async fn full_reader(map: ResolvedVc<Map>, test: u32) -> Result<Vc<u64>> {
    EXECUTIONS[test as usize].fetch_add(1, Ordering::SeqCst);
    Ok(Vc::cell(map.await?.values().map(|&v| v as u64).sum()))
}

/// `readers` plus one `full_reader` (counted in `test + 1`).
#[turbo_tasks::function(operation, root)]
async fn mixed_readers(inputs: ResolvedVc<Inputs>, test: u32, n: u32, m: u32) -> Result<Vc<u64>> {
    let map = make_map(*inputs, m).to_resolved().await?;
    let keyed = readers_sum(*inputs, test, n, m, Mode::KeyedReader as u8).await?;
    let full = full_reader(*map, test + 1).await?;
    Ok(Vc::cell(*keyed * 1_000_000 + *full))
}

/// A sparse change looked up in the converted set still invalidates the cell's keyless readers.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_converted_set_keyless_reader_invalidated() {
    const TEST: u32 = 15;
    let (n, m) = (LOOKUP_N, LOOKUP_M);
    let (tt, _dir) = create_tt_with_workers("keyed_converted_set_keyless_reader_invalidated", 4);
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = mixed_readers(inputs_vc, TEST, n, m);
        let full_sum = |values: u32, unread: u32| {
            (0..2 * m).map(|key| (values + key) as u64).sum::<u64>() + unread as u64
        };
        assert_eq!(
            *root.read_strongly_consistent().await?,
            expected(n, m, 0, 0) * 1_000_000 + full_sum(0, 0)
        );
        let owner = TaskId::try_from(*map_task_id(inputs_vc, m).read_strongly_consistent().await?)?;
        for unread in 1..=3 {
            let (before_keyed, before_full) = (executions(TEST), executions(TEST + 1));
            inputs.unread.set(unread);
            assert_eq!(
                *root.read_strongly_consistent().await?,
                expected(n, m, 0, 0) * 1_000_000 + full_sum(0, unread)
            );
            assert_eq!(executions(TEST) - before_keyed, 0);
            assert_eq!(executions(TEST + 1) - before_full, 1);
            if unread == 1 {
                assert_unconverted(&tt2, owner, "the first sparse change scans");
            } else {
                assert_repr(&tt2, owner, CONVERTED, "the second sparse change converts");
            }
        }
        anyhow::Ok(())
    })
    .await
    .unwrap();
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

/// A sparse change looked up in the converted set still invalidates a reader whose
/// `keyed_reader()` read is in progress (a provisional dependent, kept in another set).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keyed_converted_set_change_invalidates_in_progress_keyed_reader() {
    const TEST: u32 = 17;
    let (tt, _dir) = create_tt_with_workers(
        "keyed_converted_set_change_invalidates_in_progress_keyed_reader",
        4,
    );
    let tt2 = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        let inputs_op = create_inputs(TEST);
        let inputs_vc = inputs_op.resolve().strongly_consistent().await?;
        let inputs = inputs_op.read_strongly_consistent().await?;
        let root = readers(inputs_vc, TEST, LOOKUP_N, LOOKUP_M, Mode::Get as u8);
        let mut c = LookupCheck::new(TEST, &inputs, root);
        c.check(LOOKUP_N as u64, 0).await?;
        let owner = TaskId::try_from(
            *map_task_id(inputs_vc, LOOKUP_M)
                .read_strongly_consistent()
                .await?,
        )?;
        c.change_unread().await?;
        c.change_unread().await?;
        assert_repr(&tt2, owner, CONVERTED, "converted");

        let blocking = blocking_reader_root(inputs_vc, TEST, LOOKUP_M);
        let read_blocking = blocking.read_strongly_consistent();
        let change = async {
            tokio::time::timeout(BLOCKING_READER_TIMEOUT, BLOCKING_READER_STARTED.notified())
                .await
                .map_err(|_| anyhow::anyhow!("blocking reader didn't start"))?;
            // Key 0 changes while the blocking reader holds its read. Release the reader whether
            // or not the change succeeds.
            let result = async {
                c.change_one().await?;
                assert_repr(&tt2, owner, CONVERTED, "the change used the converted set");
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
        assert_eq!(executions(TEST) - before, LOOKUP_N as u64 + 2);
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;
}
