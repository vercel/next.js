use std::{
    any::Any,
    collections::VecDeque,
    fmt::Display,
    sync::Arc,
    time::{Duration, SystemTime},
};

use auto_hash_map::AutoMap;
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::{Notify, mpsc};

pub trait CompilationEvent: Sync + Send + Any {
    fn type_name(&self) -> &'static str;
    fn severity(&self) -> Severity;
    fn message(&self) -> String;
    fn to_json(&self) -> String;
}

const MAX_QUEUE_SIZE: usize = 256;

type CompilationEventChannel = mpsc::Sender<Arc<dyn CompilationEvent>>;

#[derive(Debug, Clone, Eq, PartialEq, Hash)]
enum EventChannelType {
    Global,
    Type(String),
}

/// State guarded by a single mutex so that pushing an event to history and
/// registering a subscriber observe a consistent order.
///
/// The dedup between live delivery and history replay hinges on `send` and
/// `subscribe` mutating this state under the *same* lock, and on *where* an
/// event lives at that moment:
/// - `send` locks, pushes the event to `history`, and snapshots the current `subscribers` in one
///   critical section, then delivers live after unlocking.
/// - `subscribe` locks, registers its channel in `subscribers`, and snapshots the current `history`
///   to replay in one critical section, then replays after unlocking.
///
/// Therefore, for any retained event and any open subscriber, exactly one of these holds:
/// - the event was pushed **before** the subscriber registered — it is in the subscriber's history
///   snapshot (replayed) but not in `send`'s subscriber snapshot (not delivered live), or
/// - the event was pushed **after** — it is in `send`'s subscriber snapshot (delivered live) but
///   not in the subscriber's history snapshot (not replayed).
///
/// Both critical sections run synchronously in the caller of `send` / `subscribe` (only the
/// channel sends are spawned), so they are ordered with respect to the caller's other operations,
/// including [`CompilationEventQueue::flush_and_close`].
///
/// History is bounded to `MAX_QUEUE_SIZE` events, so a late subscriber only replays the most
/// recent ones; events sent after `flush_and_close` are only recorded in history.
struct QueueState {
    /// Bounded ring buffer of recently-sent events, oldest first.
    history: VecDeque<Arc<dyn CompilationEvent>>,
    /// Active subscriber channels, keyed by the channel type they registered on. There are only a
    /// few channel types, so this is usually a small linear list.
    subscribers: AutoMap<EventChannelType, Vec<CompilationEventChannel>>,
    /// Set by `flush_and_close`: events are only recorded in history and new subscribers are not
    /// registered.
    closed: bool,
    /// Number of spawned live deliveries that haven't finished yet.
    pending: usize,
}

pub struct CompilationEventQueue {
    state: Arc<Mutex<QueueState>>,
    /// Notified when `pending` drops to zero.
    idle: Arc<Notify>,
}

impl Default for CompilationEventQueue {
    fn default() -> Self {
        Self {
            state: Arc::new(Mutex::new(QueueState {
                history: VecDeque::with_capacity(MAX_QUEUE_SIZE),
                // Subscriber lists are created lazily via `entry().or_default()`
                // when the first subscriber for a channel type registers.
                subscribers: AutoMap::new(),
                closed: false,
                pending: 0,
            })),
            idle: Arc::new(Notify::new()),
        }
    }
}

impl CompilationEventQueue {
    /// Broadcast an event to all matching subscribers and record it in history
    /// for future subscribers to replay. Delivery order is not guaranteed; see
    /// `QueueState` for the exactly-once guarantee.
    pub fn send(
        &self,
        message: Arc<dyn CompilationEvent>,
    ) -> Result<(), mpsc::error::SendError<Arc<dyn CompilationEvent>>> {
        // Under the lock: record the event in history and snapshot the set of
        // subscribers that should receive it live. Doing the push and the
        // subscriber snapshot in one critical section is what makes replay and
        // live delivery mutually exclusive per subscriber (see `QueueState`).
        let recipients = {
            let mut state = self.state.lock();

            if state.history.len() >= MAX_QUEUE_SIZE {
                state.history.pop_front();
            }
            state.history.push_back(message.clone());

            if state.closed {
                return Ok(());
            }

            // Clone the matching senders so we can `await` on delivery without
            // holding the lock. Both the subscribers registered for this event's
            // type and the global (unfiltered) subscribers receive it.
            let mut recipients = Vec::new();
            if let Some(type_subscribers) = state
                .subscribers
                .get(&EventChannelType::Type(message.type_name().to_owned()))
            {
                recipients.extend(type_subscribers.iter().cloned());
            }
            if let Some(global) = state.subscribers.get(&EventChannelType::Global) {
                recipients.extend(global.iter().cloned());
            }
            if recipients.is_empty() {
                return Ok(());
            }
            state.pending += 1;
            recipients
        };

        // Deliver live from a spawned task, without holding the lock (the
        // channels are bounded, so a send may wait for the receiver).
        let state = self.state.clone();
        let idle = self.idle.clone();
        tokio::spawn(async move {
            let mut any_closed = false;
            for sender in recipients {
                if sender.send(message.clone()).await.is_err() {
                    any_closed = true;
                }
            }

            let mut state = state.lock();
            // If any receiver was gone, prune closed channels so they don't
            // accumulate over a long session.
            if any_closed {
                state
                    .subscribers
                    .values_mut()
                    .for_each(|senders| senders.retain(|s| !s.is_closed()));
            }
            state.pending -= 1;
            if state.pending == 0 {
                idle.notify_waiters();
            }
        });

        Ok(())
    }

    /// Waits until all events sent so far have been delivered to subscribers, then closes all
    /// subscriber channels. Subscriptions drain their remaining events and then end. Events sent
    /// afterwards are only recorded in the history, and new subscriptions close after replaying
    /// it.
    pub async fn flush_and_close(&self) {
        loop {
            // Create the `Notified` future before checking `pending`, so a
            // `notify_waiters` that happens after the check still wakes it.
            let idle = self.idle.notified();
            {
                let mut state = self.state.lock();
                state.closed = true;
                if state.pending == 0 {
                    // Dropping the senders closes the subscriber channels once
                    // they are drained.
                    state.subscribers.clear();
                    return;
                }
            }
            idle.await;
        }
    }

    pub fn subscribe(
        &self,
        event_types: Option<Vec<String>>,
    ) -> mpsc::Receiver<Arc<dyn CompilationEvent>> {
        let (tx, rx) = mpsc::channel(MAX_QUEUE_SIZE);

        // Under the lock: register this subscriber (unless the queue was closed)
        // and, in the same critical section, snapshot the history it must
        // replay. Because `send` pushes to history and snapshots subscribers
        // under this same lock, an event is in this history snapshot iff it is
        // *not* in the subscriber snapshot `send` uses for it — so every event
        // reaches this subscriber exactly once. See `QueueState`.
        let replay = {
            let mut state = self.state.lock();
            let register = !state.closed;

            if let Some(event_types) = &event_types {
                // Register once per distinct type, so a repeated filter name
                // doesn't deliver live events twice.
                let mut distinct_types = event_types.iter().collect::<Vec<_>>();
                distinct_types.sort_unstable();
                distinct_types.dedup();
                if register {
                    for event_type in distinct_types {
                        state
                            .subscribers
                            .entry(EventChannelType::Type(event_type.clone()))
                            .or_default()
                            .push(tx.clone());
                    }
                }

                state
                    .history
                    .iter()
                    .filter(|event| event_types.iter().any(|t| t == event.type_name()))
                    .cloned()
                    .collect::<Vec<_>>()
            } else {
                if register {
                    state
                        .subscribers
                        .entry(EventChannelType::Global)
                        .or_default()
                        .push(tx.clone());
                }

                state.history.iter().cloned().collect::<Vec<_>>()
            }
        };

        // Replay history from a spawned task, without holding the lock. If the
        // queue was closed, `tx` was never stored and is dropped after the
        // replay, closing the receiver.
        if !replay.is_empty() {
            tokio::spawn(async move {
                for event in replay {
                    if tx.send(event).await.is_err() {
                        break;
                    }
                }
            });
        }

        rx
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize)]
pub enum Severity {
    Info,
    Trace,
    Warning,
    Error,
    Fatal,
    Event,
}

impl Display for Severity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Severity::Info => write!(f, "INFO"),
            Severity::Trace => write!(f, "TRACE"),
            Severity::Warning => write!(f, "WARNING"),
            Severity::Error => write!(f, "ERROR"),
            Severity::Fatal => write!(f, "FATAL"),
            Severity::Event => write!(f, "EVENT"),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
/// Compilation event that is used to log the duration of a task
pub struct TimingEvent {
    /// Message of the event without the timing information
    ///
    /// Example:
    /// ```rust
    /// use std::time::Duration;
    /// use turbo_tasks::message_queue::{CompilationEvent, TimingEvent};
    ///
    /// let event = TimingEvent::new("Compiled successfully".to_string(), Duration::from_millis(100));
    /// let message = event.message();
    /// assert_eq!(message, "Compiled successfully in 100ms");
    /// ```
    pub message: String,
    /// Duration in milliseconds
    pub duration: Duration,
}

impl TimingEvent {
    pub fn new(message: String, duration: Duration) -> Self {
        Self { message, duration }
    }
}

impl CompilationEvent for TimingEvent {
    fn type_name(&self) -> &'static str {
        "TimingEvent"
    }

    fn severity(&self) -> Severity {
        Severity::Event
    }

    fn message(&self) -> String {
        let duration_secs = self.duration.as_secs_f64();
        let duration_string = if duration_secs > 120.0 {
            format!("{:.1}min", duration_secs / 60.0)
        } else if duration_secs > 40.0 {
            format!("{duration_secs:.0}s")
        } else if duration_secs > 2.0 {
            format!("{duration_secs:.1}s")
        } else {
            format!("{:.0}ms", duration_secs * 1000.0)
        };
        format!("{} in {}", self.message, duration_string)
    }

    fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DiagnosticEvent {
    pub message: String,
    pub severity: Severity,
}

impl DiagnosticEvent {
    pub fn new(severity: Severity, message: String) -> Self {
        Self { message, severity }
    }
}

impl CompilationEvent for DiagnosticEvent {
    fn type_name(&self) -> &'static str {
        "DiagnosticEvent"
    }

    fn severity(&self) -> Severity {
        self.severity
    }

    fn message(&self) -> String {
        self.message.clone()
    }

    fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap()
    }
}

/// A generic trace event that carries a name, wall-clock timing, and arbitrary attributes.
/// Forwarded as a `CompilationEvent` to the JS side for inclusion in `.next/trace`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceEvent {
    pub name: &'static str,
    pub report_to_otel: bool,
    pub start_time_ms: f64,
    pub end_time_ms: f64,
    /// Should be an array of key value pairs
    pub attributes: serde_json::Value,
}

impl TraceEvent {
    pub fn new(
        name: &'static str,
        report_to_otel: bool,
        start_time_ms: f64,
        end_time_ms: f64,
        attributes: serde_json::Value,
    ) -> Self {
        // basic sanity test
        debug_assert!(matches!(attributes, serde_json::Value::Array(_)));
        Self {
            name,
            report_to_otel,
            start_time_ms,
            end_time_ms,
            attributes,
        }
    }

    /// Creates a `TraceEvent` that started at `wall_start` (wall clock) and ran for `duration`.
    ///
    /// Prefer passing a duration measured with a monotonic clock (e.g.
    /// [`std::time::Instant::elapsed`]) over computing it from two [`SystemTime`]s, so that
    /// wall-clock adjustments don't skew (or negate) the span's duration.
    pub fn new_with_duration(
        name: &'static str,
        report_to_otel: bool,
        wall_start: SystemTime,
        duration: Duration,
        attributes: serde_json::Value,
    ) -> Self {
        let start_time_ms = wall_start
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            // as_millis_f64 is not stable yet
            .as_secs_f64()
            * 1000.0;
        Self::new(
            name,
            report_to_otel,
            start_time_ms,
            start_time_ms + duration.as_secs_f64() * 1000.0,
            attributes,
        )
    }
}

impl CompilationEvent for TraceEvent {
    fn type_name(&self) -> &'static str {
        "TraceEvent"
    }

    fn severity(&self) -> Severity {
        Severity::Event
    }

    fn message(&self) -> String {
        let duration_ms = self.end_time_ms - self.start_time_ms;
        format!("{} in {:.0}ms", self.name, duration_ms)
    }

    fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::HashSet, future::Future};

    use super::*;

    /// A minimal event whose `type_name` and payload we control, so tests can
    /// assert on both delivery counts and type-filtering.
    struct TestEvent {
        type_name: &'static str,
        id: u64,
    }

    impl TestEvent {
        fn arc(type_name: &'static str, id: u64) -> Arc<dyn CompilationEvent> {
            Arc::new(TestEvent { type_name, id })
        }
    }

    impl CompilationEvent for TestEvent {
        fn type_name(&self) -> &'static str {
            self.type_name
        }
        fn severity(&self) -> Severity {
            Severity::Event
        }
        fn message(&self) -> String {
            self.id.to_string()
        }
        fn to_json(&self) -> String {
            self.id.to_string()
        }
    }

    /// Upper bound for any single queue operation in these tests, so a
    /// regression fails with a message instead of hanging CI.
    const TEST_TIMEOUT: Duration = Duration::from_secs(30);

    /// Awaits `future`, failing with `what` if it takes longer than
    /// [`TEST_TIMEOUT`].
    ///
    /// Not enforced on wasm: there, a Tokio worker parked until a timer
    /// deadline is not woken early on the wasi test host, so every timeout
    /// stalls the multi-thread tests until it expires.
    async fn bounded<T>(what: &str, future: impl Future<Output = T>) -> T {
        if cfg!(target_family = "wasm") {
            future.await
        } else {
            tokio::time::timeout(TEST_TIMEOUT, future)
                .await
                .unwrap_or_else(|_| panic!("{what} did not finish in time"))
        }
    }

    /// Flushes and closes the queue while concurrently reading the receiver
    /// (deliveries may wait on the bounded channel), and returns everything the
    /// receiver got as sorted ids (delivery order is not guaranteed).
    async fn drain(
        queue: &CompilationEventQueue,
        mut rx: mpsc::Receiver<Arc<dyn CompilationEvent>>,
    ) -> Vec<u64> {
        bounded("flush and close", async {
            let reader = async {
                let mut out = Vec::new();
                while let Some(event) = rx.recv().await {
                    out.push(event.message().parse::<u64>().unwrap());
                }
                out
            };
            let ((), mut out) = tokio::join!(queue.flush_and_close(), reader);
            out.sort_unstable();
            out
        })
        .await
    }

    #[tokio::test]
    async fn subscribe_before_send_delivers_each_event_once() {
        let queue = CompilationEventQueue::default();
        let rx = queue.subscribe(Some(vec!["TraceEvent".to_string()]));

        for id in 0..5 {
            queue.send(TestEvent::arc("TraceEvent", id)).unwrap();
        }

        assert_eq!(drain(&queue, rx).await, vec![0, 1, 2, 3, 4]);
    }

    #[tokio::test]
    async fn send_before_subscribe_replays_each_event_once() {
        let queue = CompilationEventQueue::default();
        for id in 0..5 {
            queue.send(TestEvent::arc("TraceEvent", id)).unwrap();
        }

        let rx = queue.subscribe(Some(vec!["TraceEvent".to_string()]));
        assert_eq!(drain(&queue, rx).await, vec![0, 1, 2, 3, 4]);
    }

    #[tokio::test]
    async fn subscription_filters_by_event_type() {
        let queue = CompilationEventQueue::default();
        queue.send(TestEvent::arc("TraceEvent", 1)).unwrap();
        queue.send(TestEvent::arc("TimingEvent", 2)).unwrap();

        let rx = queue.subscribe(Some(vec!["TraceEvent".to_string()]));
        queue.send(TestEvent::arc("TraceEvent", 3)).unwrap();
        queue.send(TestEvent::arc("TimingEvent", 4)).unwrap();

        // Only TraceEvents (replayed 1, replayed or live 3), never TimingEvents.
        assert_eq!(drain(&queue, rx).await, vec![1, 3]);
    }

    #[tokio::test]
    async fn global_subscription_receives_all_types() {
        let queue = CompilationEventQueue::default();
        queue.send(TestEvent::arc("TraceEvent", 1)).unwrap();

        let rx = queue.subscribe(None);
        queue.send(TestEvent::arc("TimingEvent", 2)).unwrap();

        assert_eq!(drain(&queue, rx).await, vec![1, 2]);
    }

    /// Regression test: however `send` and `subscribe` interleave, a subscriber
    /// receives every event exactly once. Previously `send` and `subscribe`
    /// touched history and the subscriber map under separate locks, so an event
    /// sent while a subscription was being set up could be delivered both live
    /// and via history replay.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_send_and_subscribe_delivers_exactly_once() {
        const EVENTS: u64 = 64;
        for _ in 0..200 {
            let queue = Arc::new(CompilationEventQueue::default());

            // Send a burst concurrently with subscribing, so the subscription's
            // register/replay critical section races the sends' push/deliver.
            let sender = {
                let queue = queue.clone();
                tokio::spawn(async move {
                    for id in 0..EVENTS {
                        queue.send(TestEvent::arc("TraceEvent", id)).unwrap();
                        tokio::task::yield_now().await;
                    }
                })
            };

            let rx = queue.subscribe(Some(vec!["TraceEvent".to_string()]));
            bounded("sender", sender).await.unwrap();

            let received = drain(&queue, rx).await;
            let unique: HashSet<u64> = received.iter().copied().collect();
            assert_eq!(
                received.len(),
                unique.len(),
                "an event was delivered more than once: {received:?}"
            );
            assert_eq!(
                received,
                (0..EVENTS).collect::<Vec<_>>(),
                "an event was never delivered"
            );
        }
    }

    #[tokio::test]
    async fn subscribe_racing_flush_and_close_ends_the_subscription() {
        for _ in 0..100 {
            let queue = Arc::new(CompilationEventQueue::default());
            let rx = queue.subscribe(None);
            queue.flush_and_close().await;
            // Whether the subscription registered before or after close, its
            // channel must end instead of lingering open.
            let mut rx = rx;
            assert!(
                bounded("closing the subscription", rx.recv())
                    .await
                    .is_none()
            );
        }
    }

    #[tokio::test]
    async fn duplicate_filter_names_deliver_once() {
        let queue = CompilationEventQueue::default();
        queue.send(TestEvent::arc("TraceEvent", 1)).unwrap();

        let rx = queue.subscribe(Some(vec![
            "TraceEvent".to_string(),
            "TraceEvent".to_string(),
        ]));
        queue.send(TestEvent::arc("TraceEvent", 2)).unwrap();

        assert_eq!(drain(&queue, rx).await, vec![1, 2]);
    }

    /// A late subscriber replays the full retained history (the oldest events
    /// have been evicted) while live events arrive concurrently; it must get
    /// every retained and later event exactly once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn full_history_replay_with_concurrent_live_events() {
        const EVICTED: u64 = 44;
        const SENT_BEFORE: u64 = MAX_QUEUE_SIZE as u64 + EVICTED;
        const SENT_AFTER: u64 = 32;

        let queue = Arc::new(CompilationEventQueue::default());
        for id in 0..SENT_BEFORE {
            queue.send(TestEvent::arc("TraceEvent", id)).unwrap();
        }

        let rx = queue.subscribe(None);
        let sender = {
            let queue = queue.clone();
            tokio::spawn(async move {
                for id in SENT_BEFORE..SENT_BEFORE + SENT_AFTER {
                    queue.send(TestEvent::arc("TraceEvent", id)).unwrap();
                    tokio::task::yield_now().await;
                }
            })
        };
        bounded("sender", sender).await.unwrap();

        assert_eq!(
            drain(&queue, rx).await,
            (EVICTED..SENT_BEFORE + SENT_AFTER).collect::<Vec<_>>()
        );
    }

    /// A delivery blocked on a full channel must finish (and stop counting as
    /// pending) once that receiver is dropped, so `flush_and_close` returns.
    #[tokio::test]
    async fn dropped_receiver_unblocks_pending_delivery() {
        let queue = CompilationEventQueue::default();
        let rx = queue.subscribe(None);
        // Fill the channel, then send one more event whose delivery blocks.
        for id in 0..=MAX_QUEUE_SIZE as u64 {
            queue.send(TestEvent::arc("TraceEvent", id)).unwrap();
        }
        tokio::task::yield_now().await;
        drop(rx);

        bounded(
            "flush_and_close after dropping the receiver",
            queue.flush_and_close(),
        )
        .await;
    }

    #[tokio::test]
    async fn send_after_close_is_replayed_only() {
        let queue = CompilationEventQueue::default();
        let rx = queue.subscribe(None);
        queue.send(TestEvent::arc("TraceEvent", 1)).unwrap();
        assert_eq!(drain(&queue, rx).await, vec![1]);

        // After close, sends are only recorded, and a new subscription replays
        // the history and then ends.
        queue.send(TestEvent::arc("TraceEvent", 2)).unwrap();
        let rx = queue.subscribe(None);
        assert_eq!(drain(&queue, rx).await, vec![1, 2]);
    }

    #[tokio::test]
    async fn test_flush_and_close() {
        let queue = CompilationEventQueue::default();
        let mut rx = queue.subscribe(None);

        queue
            .send(Arc::new(TimingEvent::new(
                "test".to_string(),
                Duration::from_millis(1),
            )))
            .unwrap();
        queue.flush_and_close().await;

        // The event is delivered before the channel closes.
        let event = rx.recv().await.unwrap();
        assert_eq!(event.message(), "test in 1ms");
        assert!(rx.recv().await.is_none());

        // Subscribing after close replays the history and closes immediately.
        let mut rx2 = queue.subscribe(None);
        let event = rx2.recv().await.unwrap();
        assert_eq!(event.message(), "test in 1ms");
        assert!(rx2.recv().await.is_none());
    }

    #[test]
    fn test_trace_event_new_with_duration() {
        let start = SystemTime::UNIX_EPOCH + Duration::from_secs(10);
        let event = TraceEvent::new_with_duration(
            "test",
            false,
            start,
            Duration::from_millis(1500),
            serde_json::json!([]),
        );
        assert_eq!(event.name, "test");
        assert!(!event.report_to_otel);
        assert_eq!(event.start_time_ms, 10_000.0);
        assert_eq!(event.end_time_ms, 11_500.0);
    }

    #[test]
    fn test_timing_event_string_formatting() {
        let tests = vec![
            (Duration::from_nanos(1588), "0ms"),
            (Duration::from_nanos(1022616), "1ms"),
            (Duration::from_millis(100), "100ms"),
            (Duration::from_millis(1000), "1000ms"),
            (Duration::from_millis(10000), "10.0s"),
            (Duration::from_millis(20381), "20.4s"),
            (Duration::from_secs(60), "60s"),
            (Duration::from_secs(100), "100s"),
            (Duration::from_secs(125), "2.1min"),
        ];

        for (duration, expected) in tests {
            let event = TimingEvent::new("Compiled successfully".to_string(), duration);
            assert_eq!(
                event.message(),
                format!("Compiled successfully in {expected}")
            );
        }
    }
}
