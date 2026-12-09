use std::{future::Future, hash::Hash, num::NonZeroUsize, task::Poll};

use anyhow::Result;
use futures::{StreamExt, channel::mpsc, future::poll_fn, select_biased, stream::FuturesUnordered};
use tracing::Span;

use super::{AdjacencyMap, VisitControlFlow, graph_store::GraphStore, with_future::With};
use crate::{manager::spawn_in_current_task, parallel::available_parallelism};

/// A visitor for [`AdjacencyMap::visit_spawned`]. It is [`Visit`][super::Visit] with two
/// differences: the future `edges` returns owns everything it needs, so it can be polled on
/// another thread, and it resolves to a value for the node next to the node's edges, which is
/// handed to `data` on the calling task.
pub trait SpawnedVisit<Node, Edge>: Send {
    /// What an `edges` future resolves to for its node, next to the node's edges.
    type Data: Send + 'static;
    type EdgesFuture: Future<Output = Result<(Self::Data, Vec<(Node, Edge)>)>> + Send + 'static;

    /// See [`Visit::visit`][super::Visit::visit].
    fn visit(&mut self, node: &Node, edge: Option<&Edge>) -> VisitControlFlow {
        let _ = node;
        let _ = edge;
        VisitControlFlow::Continue
    }

    /// Returns a future that resolves to the data and the outgoing edges of `node`. It is called
    /// once per node that is visited, on the calling task; the future may be polled on another
    /// thread.
    fn edges(&mut self, node: &Node) -> Self::EdgesFuture;

    /// Receives what the `edges` future of `node` resolved to. Called on the calling task.
    fn data(&mut self, node: &Node, data: Self::Data);

    /// Returns a [Span] for the given `node`, under which its edges are resolved and processed.
    fn span(&mut self, _node: &Node, _edge: Option<&Edge>) -> Span {
        Span::none()
    }
}

/// Fewer nodes than this are not worth a worker: their `edges` futures are polled by the calling
/// task, as [`GraphTraversal::visit`][super::GraphTraversal::visit] does for every node.
const MIN_BATCH: usize = 16;

/// The most nodes handed to one worker at a time, so that a large frontier is spread over all of
/// them and the nodes found meanwhile do not wait long for a free worker.
const MAX_BATCH: usize = 256;

/// The maximum number of workers [`spawned_traversal_workers`] returns. Every read in an `edges`
/// future is recorded as a dependency of the one calling task, which locks that task, so more
/// workers mostly wait for that lock (see `CAPTURE_EFFECTS_MAX_WORKERS`, which measured it).
const MAX_WORKERS: usize = 8;

/// The number of workers [`AdjacencyMap::visit_spawned`] should use on this machine.
pub fn spawned_traversal_workers() -> usize {
    available_parallelism()
        .map_or(1, NonZeroUsize::get)
        .min(MAX_WORKERS)
}

enum Message<Node, Edge, Data> {
    /// The `edges` future of a node finished.
    Edges(Node, Span, Result<(Data, Vec<(Node, Edge)>)>),
    /// A batch has polled all of its futures: it is finished or waits for the rest.
    Waiting,
}

impl<Node, Edge> AdjacencyMap<Node, Edge>
where
    Node: Eq + Hash + Clone + Send + 'static,
    Edge: Send + 'static,
{
    /// Builds the same map as [`GraphTraversal::visit`][super::GraphTraversal::visit] on an empty
    /// [`AdjacencyMap`], but polls the `edges` futures of large frontiers on up to `workers`
    /// other threads.
    ///
    /// `visit` polls every `edges` future in the calling task, so all of their reads happen on
    /// one thread. On a warm build each of those reads restores a task from the persistent cache,
    /// synchronously on the reading thread, and a traversal of many nodes spends most of its
    /// time there. Here the futures run as part of the current task on other threads (see
    /// [`spawn_in_current_task`]), so their reads are still tracked as the task's own
    /// dependencies. Nodes are handed out in batches of 16 to 256; while a batch polls its
    /// futures for the first time it counts as one of the `workers`. Fewer than 16 nodes, and
    /// everything when `workers` is 1, are polled by the calling task.
    ///
    /// The map does not depend on which thread resolved a node or on the order the futures
    /// finish in: a node's edges are inserted in the order its future returned them.
    ///
    /// After an error no further node is visited, and the first error is returned once the
    /// futures that were already started have finished.
    ///
    /// Must be called from within a task execution.
    pub async fn visit_spawned<VisitImpl>(
        root_nodes: Vec<Node>,
        mut visit: VisitImpl,
        workers: usize,
    ) -> Result<Self>
    where
        VisitImpl: SpawnedVisit<Node, Edge>,
    {
        let mut store = AdjacencyMap::new();
        // Nodes that were entered and whose `edges` future was not handed to anyone yet.
        let mut pending = Vec::new();
        for node in root_nodes {
            add_node(&mut store, &mut visit, &mut pending, None, node);
        }

        let (sender, mut receiver) = mpsc::unbounded();
        // `edges` futures polled by this task.
        let mut local = FuturesUnordered::new();
        // The spawned batches.
        let mut batches = FuturesUnordered::new();
        // The number of batches that have not reported `Message::Waiting` yet.
        let mut busy_workers = 0;
        // The number of nodes handed to a batch or to `local` whose edges were not reported yet.
        let mut outstanding = 0;
        let mut result = Ok(());
        loop {
            if result.is_err() {
                pending.clear();
            }
            while workers > 1 && pending.len() >= MIN_BATCH && busy_workers < workers {
                let size = pending
                    .len()
                    .div_ceil(workers - busy_workers)
                    .clamp(MIN_BATCH, MAX_BATCH);
                let batch = pending.split_off(pending.len() - size);
                outstanding += size;
                busy_workers += 1;
                batches.push(spawn_in_current_task(run_batch(batch, sender.clone())));
            }
            // A small frontier is polled here, unless a busy worker is about to report more
            // nodes that could fill a batch together with it.
            if !pending.is_empty() && (workers <= 1 || busy_workers == 0) {
                outstanding += pending.len();
                local.extend(pending.drain(..));
            }
            if outstanding == 0 && pending.is_empty() {
                break;
            }

            let (node, span, edges) = select_biased! {
                message = receiver.select_next_some() => match message {
                    Message::Edges(node, span, edges) => (node, span, edges),
                    Message::Waiting => {
                        busy_workers -= 1;
                        continue;
                    }
                },
                item = local.select_next_some() => item,
                // A batch only returns after it reported all of its nodes. Awaiting it here
                // resumes its panic, if it panicked.
                () = batches.select_next_some() => continue,
            };
            outstanding -= 1;
            match edges {
                Ok((data, edges)) => {
                    if result.is_ok() {
                        visit.data(&node, data);
                        let _guard = span.enter();
                        for (child, edge) in edges {
                            add_node(
                                &mut store,
                                &mut visit,
                                &mut pending,
                                Some((&node, edge)),
                                child,
                            );
                        }
                    }
                }
                Err(err) => {
                    if result.is_ok() {
                        result = Err(err);
                    }
                }
            }
        }
        // Every node was reported, so the batches are about to return. Wait for them, so none of
        // them still runs as part of this task when this returns.
        while batches.next().await.is_some() {}
        result.map(|()| store)
    }
}

/// Inserts `node` (reached from `from`, or a root) into `store` as
/// [`GraphTraversal::visit`][super::GraphTraversal::visit] does, and adds its `edges` future to
/// `pending` when the node is entered.
fn add_node<Node, Edge, VisitImpl>(
    store: &mut AdjacencyMap<Node, Edge>,
    visit: &mut VisitImpl,
    pending: &mut Vec<With<VisitImpl::EdgesFuture, Node>>,
    from: Option<(&Node, Edge)>,
    node: Node,
) where
    Node: Eq + Hash + Clone + Send + 'static,
    Edge: Send + 'static,
    VisitImpl: SpawnedVisit<Node, Edge>,
{
    let edge = from.as_ref().map(|(_, edge)| edge);
    match visit.visit(&node, edge) {
        VisitControlFlow::Continue => {
            if let Some(handle) = store.try_enter(&node) {
                let span = visit.span(&node, edge);
                pending.push(With::new(visit.edges(&node), span, handle));
            }
            store.insert(from, node);
        }
        VisitControlFlow::Skip => {
            store.insert(from, node);
        }
        VisitControlFlow::Exclude => {
            // do nothing
        }
    }
}

/// Polls the `edges` futures of `batch` and reports each one to `sender` as it finishes, then
/// [`Message::Waiting`] once: when all futures have been polled and some are not finished, or
/// when all of them are finished.
async fn run_batch<Node, Edge, Data, EdgesFuture>(
    batch: Vec<With<EdgesFuture, Node>>,
    sender: mpsc::UnboundedSender<Message<Node, Edge, Data>>,
) where
    EdgesFuture: Future<Output = Result<(Data, Vec<(Node, Edge)>)>>,
{
    let mut futures = batch.into_iter().collect::<FuturesUnordered<_>>();
    let mut reported_waiting = false;
    // A failed send means the traversal was dropped: nobody waits for the reports anymore.
    poll_fn(|cx| {
        loop {
            match futures.poll_next_unpin(cx) {
                Poll::Ready(Some((node, span, edges))) => {
                    let _ = sender.unbounded_send(Message::Edges(node, span, edges));
                }
                Poll::Ready(None) => {
                    if !reported_waiting {
                        let _ = sender.unbounded_send(Message::Waiting);
                    }
                    return Poll::Ready(());
                }
                Poll::Pending => {
                    if !reported_waiting {
                        reported_waiting = true;
                        let _ = sender.unbounded_send(Message::Waiting);
                    }
                    return Poll::Pending;
                }
            }
        }
    })
    .await
}
