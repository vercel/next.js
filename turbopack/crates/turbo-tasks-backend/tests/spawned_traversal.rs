#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

use std::{
    collections::HashSet,
    future::Future,
    pin::Pin,
    sync::{Arc, Condvar, Mutex},
    thread::{self, ThreadId},
    time::Duration,
};

use anyhow::{Result, bail};
use rustc_hash::FxHashMap;
use turbo_tasks::{
    Vc,
    graph::{AdjacencyMap, GraphTraversal, SpawnedVisit, VisitControlFlow},
};
use turbo_tasks_testing::{Registration, register, run_once};

static REGISTRATION: Registration = register!();

const NODES: u32 = 5000;

/// The children of `node` in a graph of [`NODES`] nodes where every node is reachable from node
/// 0, most nodes have several parents, and the frontier is hundreds of nodes wide.
#[turbo_tasks::value(transparent)]
struct Children(Vec<u32>);

#[turbo_tasks::function]
fn children(node: u32) -> Vc<Children> {
    let mut children = Vec::new();
    for child in [
        node * 5 + 1,
        node * 5 + 2,
        node * 5 + 3,
        node * 7 + 11,
        node / 3,
    ] {
        if child < NODES && child != node {
            children.push(child);
        }
    }
    Vc::cell(children)
}

fn control_flow(node: u32) -> VisitControlFlow {
    if node % 11 == 5 {
        VisitControlFlow::Exclude
    } else if node % 7 == 3 {
        VisitControlFlow::Skip
    } else {
        VisitControlFlow::Continue
    }
}

/// The edges of `node` with the edge data `(node, index of the edge)`, read from a task.
async fn edges_of(node: u32) -> Result<Vec<(u32, (u32, usize))>> {
    Ok(children(node)
        .await?
        .iter()
        .enumerate()
        .map(|(i, &child)| (child, (node, i)))
        .collect())
}

type EdgesFuture = Pin<Box<dyn Future<Output = Result<(u32, Vec<(u32, (u32, usize))>)>> + Send>>;

/// Records the data of every node, which is the node's own id.
#[derive(Default)]
struct RecordingVisit {
    data: FxHashMap<u32, u32>,
}

impl SpawnedVisit<u32, (u32, usize)> for RecordingVisit {
    type Data = u32;
    type EdgesFuture = EdgesFuture;

    fn visit(&mut self, node: &u32, _edge: Option<&(u32, usize)>) -> VisitControlFlow {
        control_flow(*node)
    }

    fn edges(&mut self, node: &u32) -> Self::EdgesFuture {
        let node = *node;
        Box::pin(async move { Ok((node, edges_of(node).await?)) })
    }

    fn data(&mut self, node: &u32, data: u32) {
        assert!(
            self.data.insert(*node, data).is_none(),
            "data of node {node} reported twice"
        );
    }
}

struct ByRef<'a>(&'a mut RecordingVisit);

impl SpawnedVisit<u32, (u32, usize)> for ByRef<'_> {
    type Data = u32;
    type EdgesFuture = EdgesFuture;

    fn visit(&mut self, node: &u32, edge: Option<&(u32, usize)>) -> VisitControlFlow {
        self.0.visit(node, edge)
    }

    fn edges(&mut self, node: &u32) -> Self::EdgesFuture {
        self.0.edges(node)
    }

    fn data(&mut self, node: &u32, data: u32) {
        self.0.data(node, data)
    }
}

struct SerialVisit;

impl turbo_tasks::graph::Visit<u32, (u32, usize)> for SerialVisit {
    type EdgesIntoIter = Vec<(u32, (u32, usize))>;
    type EdgesFuture = Pin<Box<dyn Future<Output = Result<Self::EdgesIntoIter>> + Send>>;

    fn visit(&mut self, node: &u32, _edge: Option<&(u32, usize)>) -> VisitControlFlow {
        control_flow(*node)
    }

    fn edges(&mut self, node: &u32) -> Self::EdgesFuture {
        Box::pin(edges_of(*node))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn visit_spawned_builds_the_map_of_visit() -> Result<()> {
    run_once(&REGISTRATION, async || {
        builds_the_map_of_visit().read_strongly_consistent().await?;
        Ok(())
    })
    .await
}

#[turbo_tasks::function(operation, root)]
async fn builds_the_map_of_visit() -> Result<Vc<()>> {
    {
        let roots = vec![0, 2, 0, 17];
        let serial = AdjacencyMap::new()
            .visit(roots.clone(), SerialVisit)
            .await
            .completed()?;
        let entered = serial.len();
        let expected = serial.into_breadth_first_edges().collect::<Vec<_>>();
        assert!(entered > 2000, "the graph should be large, got {entered}");

        for workers in [1, 2, 4, 8] {
            let mut visit = RecordingVisit::default();
            let spawned =
                AdjacencyMap::visit_spawned(roots.clone(), ByRef(&mut visit), workers).await?;
            assert_eq!(spawned.len(), entered, "{workers} workers");
            assert_eq!(visit.data.len(), entered, "{workers} workers");
            assert!(visit.data.iter().all(|(node, data)| node == data));
            let edges = spawned.into_breadth_first_edges().collect::<Vec<_>>();
            assert!(edges == expected, "{workers} workers: the maps differ");
        }
    }
    Ok(Vc::cell(()))
}

/// The threads that polled an `edges` future, and whether a future gave up waiting for a second
/// one.
#[derive(Default)]
struct PollingThreads {
    threads: HashSet<ThreadId>,
    gave_up: bool,
}

/// Blocks every `edges` future on its first poll until futures have been polled on two threads.
struct TwoThreadsVisit {
    threads: Arc<(Mutex<PollingThreads>, Condvar)>,
}

impl SpawnedVisit<u32, ()> for TwoThreadsVisit {
    type Data = ();
    type EdgesFuture = Pin<Box<dyn Future<Output = Result<((), Vec<(u32, ())>)>> + Send>>;

    fn edges(&mut self, _node: &u32) -> Self::EdgesFuture {
        let threads = self.threads.clone();
        Box::pin(async move {
            let (state, changed) = &*threads;
            let mut state = state.lock().unwrap();
            state.threads.insert(thread::current().id());
            changed.notify_all();
            // A hang guard, not a timing assumption: it only ends the wait when no second thread
            // ever polls a future. The first future that gives up releases the others.
            let (mut state, _) = changed
                .wait_timeout_while(state, Duration::from_secs(60), |state| {
                    state.threads.len() < 2 && !state.gave_up
                })
                .unwrap();
            if state.threads.len() < 2 {
                state.gave_up = true;
                changed.notify_all();
                bail!("every edges future was polled on one thread");
            }
            Ok(((), Vec::new()))
        })
    }

    fn data(&mut self, _node: &u32, _data: ()) {}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn visit_spawned_polls_a_large_frontier_on_several_threads() -> Result<()> {
    run_once(&REGISTRATION, async || {
        polls_a_large_frontier_on_several_threads()
            .read_strongly_consistent()
            .await?;
        Ok(())
    })
    .await
}

#[turbo_tasks::function(operation, root)]
async fn polls_a_large_frontier_on_several_threads() -> Result<Vc<()>> {
    let visit = TwoThreadsVisit {
        threads: Default::default(),
    };
    let map = AdjacencyMap::visit_spawned((0..256).collect(), visit, 4).await?;
    assert_eq!(map.len(), 256);
    Ok(Vc::cell(()))
}

struct FailingVisit;

impl SpawnedVisit<u32, ()> for FailingVisit {
    type Data = ();
    type EdgesFuture = Pin<Box<dyn Future<Output = Result<((), Vec<(u32, ())>)>> + Send>>;

    fn edges(&mut self, node: &u32) -> Self::EdgesFuture {
        let node = *node;
        Box::pin(async move {
            if node == 300 {
                bail!("node 300 has no edges");
            }
            Ok((
                (),
                if node < 200 {
                    vec![(node + 200, ())]
                } else {
                    Vec::new()
                },
            ))
        })
    }

    fn data(&mut self, _node: &u32, _data: ()) {}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn visit_spawned_returns_the_error_of_an_edges_future() -> Result<()> {
    run_once(&REGISTRATION, async || {
        returns_the_error_of_an_edges_future()
            .read_strongly_consistent()
            .await?;
        Ok(())
    })
    .await
}

#[turbo_tasks::function(operation, root)]
async fn returns_the_error_of_an_edges_future() -> Result<Vc<()>> {
    for workers in [1, 4] {
        let Err(err) = AdjacencyMap::visit_spawned((0..200).collect(), FailingVisit, workers).await
        else {
            bail!("expected an error with {workers} workers");
        };
        assert_eq!(err.to_string(), "node 300 has no edges");
    }
    Ok(Vc::cell(()))
}
