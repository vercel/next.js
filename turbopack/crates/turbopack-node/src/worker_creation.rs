//! Ownership of worker threads that are being created.
//!
//! Creating a worker thread is asynchronous: Rust asks JS to spawn a worker, and the worker
//! reports itself once its script has loaded. Workers load at different speeds, so their reports
//! arrive in any order. Each request therefore allocates a unique worker id before the worker is
//! launched. The worker reports it back, which hands every worker to exactly the request that
//! asked for it, even across pools, and keeps it for its whole lifetime: tasks are routed to it and
//! it is terminated by that id.
//!
//! The request that asked for a worker may be cancelled before the worker arrives. The worker then
//! has no owner, so it is terminated with the pool options of its request.

use std::sync::Arc;

use anyhow::{Result, bail};
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use tokio::sync::oneshot;

use crate::ids::WorkerId;

/// What a pending creation request is answered with: that its worker is ready, or why it failed
/// to start.
type CreationResult = Result<(), String>;

struct PendingCreation<O> {
    sender: oneshot::Sender<CreationResult>,
    options: O,
}

struct State<O> {
    /// The next worker id to hand out, or `None` once all ids are used up. Ids are never reused,
    /// so a late report can't be mistaken for a newer request.
    next_id: Option<u32>,
    pending: FxHashMap<WorkerId, PendingCreation<O>>,
}

/// The worker-thread creation requests that are waiting for their worker.
///
/// `O` identifies the pool a worker belongs to; it's passed to `terminate`, with the worker's id,
/// when a worker that nobody owns anymore has to be terminated.
pub(crate) struct PendingCreations<O> {
    state: Mutex<State<O>>,
    terminate: Box<dyn Fn(O, WorkerId) + Send + Sync>,
}

impl<O: Clone> PendingCreations<O> {
    pub(crate) fn new(terminate: impl Fn(O, WorkerId) + Send + Sync + 'static) -> Arc<Self> {
        Self::with_first_id(terminate, 0)
    }

    fn with_first_id(
        terminate: impl Fn(O, WorkerId) + Send + Sync + 'static,
        first_id: u32,
    ) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                next_id: Some(first_id),
                pending: FxHashMap::default(),
            }),
            terminate: Box::new(terminate),
        })
    }

    /// Registers a creation request for a worker of the pool `options`. Pass
    /// [`CreationWaiter::id`] to the worker, which reports it back through [`Self::created`] or
    /// [`Self::failed`].
    pub(crate) fn register(self: &Arc<Self>, options: O) -> Result<CreationWaiter<O>> {
        let (sender, receiver) = oneshot::channel();
        let mut state = self.state.lock();
        let Some(next_id) = state.next_id else {
            bail!("All worker thread ids are used up");
        };
        state.next_id = next_id.checked_add(1);
        let id = WorkerId(next_id);
        state.pending.insert(
            id,
            PendingCreation {
                sender,
                options: options.clone(),
            },
        );
        Ok(CreationWaiter {
            id,
            receiver,
            options,
            pending: self.clone(),
        })
    }

    /// Removes a request whose creation could not be started. Its waiter fails.
    pub(crate) fn rollback(&self, id: WorkerId) {
        self.state.lock().pending.remove(&id);
    }

    /// Hands the worker created for the request `id` to that request. If the request was
    /// cancelled, the worker is terminated instead. Reports for unknown or already handled ids are
    /// ignored.
    pub(crate) fn created(&self, id: WorkerId) {
        let Some(PendingCreation { sender, options }) = self.state.lock().pending.remove(&id)
        else {
            return;
        };
        if sender.send(Ok(())).is_err() {
            (self.terminate)(options, id);
        }
    }

    /// Fails the request `id`, whose worker failed before it was ready. Returns whether the
    /// request was still pending, i.e. whether this report was handled. The worker is gone or
    /// exiting, so it's not terminated.
    pub(crate) fn failed(&self, id: WorkerId, reason: impl Into<String>) -> bool {
        let Some(PendingCreation { sender, .. }) = self.state.lock().pending.remove(&id) else {
            return false;
        };
        let _ = sender.send(Err(reason.into()));
        true
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.state.lock().pending.len()
    }
}

/// Waits for the worker of one creation request.
///
/// Dropping it without receiving the worker cancels the request: a worker that was already sent is
/// terminated right away, and one that arrives later is terminated by
/// [`PendingCreations::created`].
pub(crate) struct CreationWaiter<O: Clone> {
    id: WorkerId,
    receiver: oneshot::Receiver<CreationResult>,
    options: O,
    pending: Arc<PendingCreations<O>>,
}

impl<O: Clone> CreationWaiter<O> {
    pub(crate) fn id(&self) -> WorkerId {
        self.id
    }

    /// Waits until the worker is ready, and returns its id.
    pub(crate) async fn wait(mut self) -> Result<WorkerId> {
        match (&mut self.receiver).await {
            Ok(Ok(())) => Ok(self.id),
            Ok(Err(reason)) => bail!("The worker thread failed to start: {reason}"),
            Err(_) => bail!("The worker thread creation was abandoned"),
        }
    }
}

impl<O: Clone> Drop for CreationWaiter<O> {
    fn drop(&mut self) {
        // Closing first makes a later `created` see the request as cancelled, so it terminates
        // the worker itself. A worker that was sent before can still be received here.
        self.receiver.close();
        if let Ok(Ok(())) = self.receiver.try_recv() {
            (self.pending.terminate)(self.options.clone(), self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::PendingCreations;
    use crate::ids::WorkerId;

    type Terminated = Arc<Mutex<Vec<(&'static str, WorkerId)>>>;

    fn pending() -> (Arc<PendingCreations<&'static str>>, Terminated) {
        pending_from(0)
    }

    fn pending_from(first_id: u32) -> (Arc<PendingCreations<&'static str>>, Terminated) {
        let terminated = Terminated::default();
        let recorded = terminated.clone();
        let pending = PendingCreations::with_first_id(
            move |options, worker_id| recorded.lock().unwrap().push((options, worker_id)),
            first_id,
        );
        (pending, terminated)
    }

    fn terminated(terminated: &Terminated) -> Vec<(&'static str, WorkerId)> {
        terminated.lock().unwrap().clone()
    }

    #[tokio::test]
    async fn successful_creation_hands_the_worker_to_its_request() {
        let (pending, terminated_workers) = pending();
        let waiter = pending.register("pool-a").unwrap();
        let id = waiter.id();

        pending.created(id);

        assert_eq!(waiter.wait().await.unwrap(), id);
        assert_eq!(pending.len(), 0);
        assert!(terminated(&terminated_workers).is_empty());
    }

    #[tokio::test]
    async fn worker_of_a_request_cancelled_before_delivery_is_terminated_once() {
        let (pending, terminated_workers) = pending();
        let waiter = pending.register("pool-a").unwrap();
        let id = waiter.id();

        drop(waiter);
        assert!(terminated(&terminated_workers).is_empty());
        // The request stays registered until its worker arrives.
        assert_eq!(pending.len(), 1);

        pending.created(id);
        // A repeated report changes nothing.
        pending.created(id);

        assert_eq!(terminated(&terminated_workers), vec![("pool-a", id)]);
        assert_eq!(pending.len(), 0);
    }

    #[tokio::test]
    async fn worker_sent_to_a_request_cancelled_before_receiving_it_is_terminated_once() {
        let (pending, terminated_workers) = pending();
        let waiter = pending.register("pool-a").unwrap();
        let id = waiter.id();

        pending.created(id);
        assert!(terminated(&terminated_workers).is_empty());

        drop(waiter);

        assert_eq!(terminated(&terminated_workers), vec![("pool-a", id)]);
        assert_eq!(pending.len(), 0);
    }

    #[tokio::test]
    async fn out_of_order_workers_reach_their_own_requests_across_pools() {
        let (pending, terminated_workers) = pending();
        let waiter_a = pending.register("pool-a").unwrap();
        let waiter_b = pending.register("pool-b").unwrap();
        let id_a = waiter_a.id();
        let id_b = waiter_b.id();
        assert_ne!(id_a, id_b);

        drop(waiter_a);
        // The workers start in the reverse order of their requests.
        pending.created(id_b);
        pending.created(id_a);

        assert_eq!(waiter_b.wait().await.unwrap(), id_b);
        assert_eq!(terminated(&terminated_workers), vec![("pool-a", id_a)]);
        assert_eq!(pending.len(), 0);
    }

    #[tokio::test]
    async fn failure_report_fails_the_request_and_removes_it() {
        let (pending, terminated_workers) = pending();
        let waiter = pending.register("pool-a").unwrap();

        assert!(pending.failed(waiter.id(), "exited with code 1 before it was ready"));
        assert_eq!(pending.len(), 0);

        let error = waiter.wait().await.unwrap_err();
        assert!(
            format!("{error:#}").contains("exited with code 1 before it was ready"),
            "{error:#}"
        );
        assert!(terminated(&terminated_workers).is_empty());
    }

    #[tokio::test]
    async fn failure_after_cancellation_removes_the_request_without_terminating() {
        let (pending, terminated_workers) = pending();
        let waiter = pending.register("pool-a").unwrap();
        let id = waiter.id();

        drop(waiter);

        assert!(pending.failed(id, "worker error"));
        assert_eq!(pending.len(), 0);
        assert!(terminated(&terminated_workers).is_empty());
    }

    #[tokio::test]
    async fn stale_reports_change_nothing() {
        let (pending, terminated_workers) = pending();
        let waiter = pending.register("pool-a").unwrap();
        let id = waiter.id();

        // Unknown ids.
        let unknown = WorkerId(id.0 + 1);
        pending.created(unknown);
        assert!(!pending.failed(unknown, "unknown"));
        assert_eq!(pending.len(), 1);

        pending.created(id);
        assert_eq!(waiter.wait().await.unwrap(), id);

        // Already handled id: e.g. the `exit` of a worker that was delivered.
        assert!(!pending.failed(id, "exited with code 0"));
        pending.created(id);

        let failed_waiter = pending.register("pool-b").unwrap();
        let failed_id = failed_waiter.id();
        assert!(pending.failed(failed_id, "worker error"));
        // A second report for the same failure is not handled again.
        assert!(!pending.failed(failed_id, "exited with code 1"));
        assert!(failed_waiter.wait().await.is_err());

        assert_eq!(pending.len(), 0);
        assert!(terminated(&terminated_workers).is_empty());
    }

    #[tokio::test]
    async fn rollback_removes_the_request() {
        let (pending, terminated_workers) = pending();
        let waiter = pending.register("pool-a").unwrap();

        pending.rollback(waiter.id());

        assert_eq!(pending.len(), 0);
        assert!(waiter.wait().await.is_err());
        assert!(terminated(&terminated_workers).is_empty());
    }

    #[tokio::test]
    async fn worker_ids_are_not_reused_when_exhausted() {
        let (pending, terminated_workers) = pending_from(u32::MAX);

        let last = pending.register("pool-a").unwrap();
        assert_eq!(last.id(), WorkerId(u32::MAX));

        assert!(pending.register("pool-b").is_err());
        assert!(pending.register("pool-c").is_err());
        assert_eq!(pending.len(), 1);

        pending.created(last.id());
        assert_eq!(last.wait().await.unwrap(), WorkerId(u32::MAX));
        assert!(terminated(&terminated_workers).is_empty());
    }
}
