//! Comments created in the viewer and the queue that hands them to the agent.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, watch};

/// What a comment refers to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FeedbackKind {
    /// Selected shapes and/or connectors.
    Cells,
    /// Rectangle on the canvas (with screenshot).
    Area,
    /// Free-form message not tied to a location.
    General,
}

/// What the user wants done with the selected cells.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    /// Free comment.
    #[default]
    Comment,
    /// Replace the label with `replacement`.
    Relabel,
    /// Remove the cells.
    Delete,
}

/// Shape of a sketch drawn over the diagram.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShapeKind {
    /// Freehand stroke.
    #[default]
    Pen,
    Arrow,
    Rect,
    /// Note typed onto the canvas.
    Text,
}

/// One shape of a sketch, described for the agent. Coordinates in diagram units.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchShape {
    #[serde(rename = "type")]
    pub kind: ShapeKind,
    /// Bounding box `[x, y, w, h]`.
    #[serde(default)]
    pub bounds: [f64; 4],
    /// Arrow tail and head.
    #[serde(default)]
    pub from: Option<[f64; 2]>,
    #[serde(default)]
    pub to: Option<[f64; 2]>,
    /// Freehand stroke whose ends meet: it encircles something.
    #[serde(default)]
    pub closed: bool,
    /// Cells the shape touches (pen), encircles (closed pen) or encloses (rectangle), as `id "label"`.
    #[serde(default)]
    pub cells: Vec<String>,
    /// Cells at the arrow's tail and head, as `id "label"`.
    #[serde(default)]
    pub from_cell: Option<String>,
    #[serde(default)]
    pub to_cell: Option<String>,
    /// Typed note (text shapes).
    #[serde(default)]
    pub label: Option<String>,
}

/// A cell the comment points at, as the viewer saw it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellRef {
    pub id: String,
    /// `vertex`, `edge` or `group`.
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub style: Option<String>,
    /// Bounds `[x, y, w, h]` in diagram units.
    #[serde(default)]
    pub bounds: Option<[f64; 4]>,
    /// Connected cells of an edge: `id "label"`.
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub target: Option<String>,
    /// Container (group, swimlane) the cell sits in: `id "label"`.
    #[serde(default)]
    pub container: Option<String>,
    /// Groups and containers: the cells directly inside, as `id "label"`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<String>,
    /// 1-based line in the file, filled in by the backend.
    #[serde(default)]
    pub line: Option<u32>,
}

/// One comment from the user.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackItem {
    /// Stable id like `c3`, used by the agent to resolve comments.
    pub id: String,
    pub kind: FeedbackKind,
    /// 1-based page number (0 for general comments).
    #[serde(default)]
    pub page: u32,
    #[serde(default)]
    pub page_name: Option<String>,
    #[serde(default)]
    pub action: Action,
    /// New label, for [`Action::Relabel`].
    #[serde(default)]
    pub replacement: Option<String>,
    /// Selected cells, or the cells inside an area.
    #[serde(default)]
    pub cells: Vec<CellRef>,
    #[serde(default)]
    pub comment: String,
    /// Area `[x, y, w, h]` in diagram units, for [`FeedbackKind::Area`].
    #[serde(default)]
    pub rect: Option<[f64; 4]>,
    /// Full-resolution PNG screenshot as base64 (no `data:` prefix).
    #[serde(default)]
    pub image: Option<String>,
    /// Downscaled PNG sent to the agent by default.
    #[serde(default)]
    pub preview: Option<String>,
    /// Sketch drawn over the diagram (area comments); `image` shows it, `clean` the area without it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shapes: Vec<SketchShape>,
    /// Full-resolution PNG of a sketch's area without the sketch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clean: Option<String>,
}

/// After the first comment arrives, wait this long so a burst is delivered together.
const BATCH_GRACE: Duration = Duration::from_millis(300);

/// How a [`FeedbackQueue::wait`] ended.
#[derive(Debug, Clone, PartialEq)]
pub enum WaitOutcome {
    /// Comments for the agent (removed from the queue).
    Items(Vec<FeedbackItem>),
    /// Nothing arrived within the timeout.
    TimedOut,
    /// The document was closed.
    Closed,
    /// A newer wait on the same queue took over. Older waits are stale — the
    /// agent abandoned them (cancelled tool call, restarted MCP server, …).
    Superseded,
    /// The agent cancelled the call (`notifications/cancelled` or `tasks/cancel`).
    Cancelled,
}

/// Queue between the viewer (producer) and the agent (consumer).
///
/// Only the most recent waiter may take comments: an agent never waits twice
/// for the same document at once, so an older waiter is always a leftover of an
/// abandoned call. Letting it drain the queue would hand comments to nobody.
#[derive(Debug)]
pub struct FeedbackQueue {
    items: Mutex<Vec<FeedbackItem>>,
    /// Bumped on every change (push, close, new waiter). A `watch` channel never
    /// loses a wake-up: `changed()` completes if anything happened since the
    /// waiter last looked.
    signal: watch::Sender<u64>,
    listeners: AtomicUsize,
    closed: AtomicBool,
    /// Incremented by every new waiter; only the waiter holding the latest value drains.
    generation: AtomicU64,
}

impl Default for FeedbackQueue {
    fn default() -> Self {
        Self {
            items: Mutex::default(),
            signal: watch::channel(0).0,
            listeners: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            generation: AtomicU64::new(0),
        }
    }
}

impl FeedbackQueue {
    /// Add comments and wake up the waiting agent. A comment whose id is
    /// already queued replaces the queued one.
    pub fn push(&self, items: impl IntoIterator<Item = FeedbackItem>) {
        let mut queue = self.items.lock().unwrap();
        let mut added = false;
        for item in items {
            if let Some(queued) = queue.iter_mut().find(|q| q.id == item.id) {
                *queued = item;
            } else {
                queue.push(item);
            }
            added = true;
        }
        if added {
            drop(queue);
            self.wake();
        }
    }

    /// Put comments back at the front (they were taken but never delivered).
    pub fn push_front(&self, items: Vec<FeedbackItem>) {
        let mut queue = self.items.lock().unwrap();
        let ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
        queue.retain(|q| !ids.contains(&q.id));
        queue.splice(0..0, items);
        drop(queue);
        self.wake();
    }

    fn wake(&self) {
        self.signal.send_modify(|v| *v = v.wrapping_add(1));
    }

    /// Take all queued comments.
    pub fn drain(&self) -> Vec<FeedbackItem> {
        std::mem::take(&mut *self.items.lock().unwrap())
    }

    /// Number of queued comments.
    pub fn len(&self) -> usize {
        self.items.lock().unwrap().len()
    }

    /// Release all waiting agents for good (the document was closed).
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.wake();
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Number of waits started so far (only grows; lets tests sync on a new waiter).
    #[cfg(test)]
    pub(crate) fn waits_started(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// Number of agents currently blocked in [`Self::wait`].
    pub fn listeners(&self) -> usize {
        self.listeners.load(Ordering::SeqCst)
    }

    /// Wait until comments are available and take them. Ends early when the
    /// timeout elapses, the queue is closed, `cancel` is notified or a newer
    /// wait starts. `on_listen_start` runs once listening has started.
    pub async fn wait(
        &self,
        timeout: Duration,
        cancel: &Notify,
        on_listen_start: impl FnOnce(),
    ) -> WaitOutcome {
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        // wake older waiters so they notice they are superseded
        self.wake();
        let mut changes = self.signal.subscribe();
        let _guard = ListenerGuard::new(self, on_listen_start);
        let current = || self.generation.load(Ordering::SeqCst) == generation;
        let deadline = tokio::time::Instant::now() + timeout;
        let cancelled = cancel.notified();
        tokio::pin!(cancelled);
        let mut waited = false;
        loop {
            // `changes` was marked as seen before these checks, so a push in between is not missed.
            if !current() {
                return WaitOutcome::Superseded;
            }
            if self.is_closed() {
                return WaitOutcome::Closed;
            }
            if self.len() > 0 {
                // Coalesce bursts pushed while actively waiting; comments already queued
                // when `wait` starts (or an immediate `timeout == 0` poll) return right away.
                if waited && !timeout.is_zero() {
                    let grace_deadline = tokio::time::Instant::now() + BATCH_GRACE;
                    loop {
                        tokio::select! {
                            () = tokio::time::sleep_until(grace_deadline) => break,
                            () = &mut cancelled => return WaitOutcome::Cancelled,
                            _ = changes.changed() => {
                                if !current() {
                                    return WaitOutcome::Superseded;
                                }
                                if self.is_closed() {
                                    return WaitOutcome::Closed;
                                }
                            }
                        }
                    }
                    if !current() {
                        return WaitOutcome::Superseded;
                    }
                    if self.is_closed() {
                        return WaitOutcome::Closed;
                    }
                }
                return WaitOutcome::Items(self.drain());
            }
            if timeout.is_zero() {
                return WaitOutcome::TimedOut;
            }
            waited = true;
            tokio::select! {
                _ = changes.changed() => {}
                () = &mut cancelled => return WaitOutcome::Cancelled,
                () = tokio::time::sleep_until(deadline) => {
                    if !current() {
                        return WaitOutcome::Superseded;
                    }
                    if self.is_closed() {
                        return WaitOutcome::Closed;
                    }
                    let items = self.drain();
                    return if items.is_empty() { WaitOutcome::TimedOut } else { WaitOutcome::Items(items) };
                }
            }
        }
    }
}

struct ListenerGuard<'a> {
    queue: &'a FeedbackQueue,
}

impl<'a> ListenerGuard<'a> {
    fn new(queue: &'a FeedbackQueue, on_start: impl FnOnce()) -> Self {
        queue.listeners.fetch_add(1, Ordering::SeqCst);
        on_start();
        Self { queue }
    }
}

impl Drop for ListenerGuard<'_> {
    fn drop(&mut self) {
        self.queue.listeners.fetch_sub(1, Ordering::SeqCst);
    }
}

#[cfg(test)]
pub(crate) fn item(id: &str) -> FeedbackItem {
    FeedbackItem {
        id: id.into(),
        kind: FeedbackKind::General,
        page: 0,
        page_name: None,
        action: Action::Comment,
        replacement: None,
        cells: Vec::new(),
        comment: format!("comment {id}"),
        rect: None,
        image: None,
        preview: None,
        shapes: Vec::new(),
        clean: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn ids(outcome: &WaitOutcome) -> Vec<&str> {
        match outcome {
            WaitOutcome::Items(items) => items.iter().map(|i| i.id.as_str()).collect(),
            other => panic!("expected items, got {other:?}"),
        }
    }

    async fn wait(q: &FeedbackQueue, secs: u64) -> WaitOutcome {
        q.wait(Duration::from_secs(secs), &Notify::new(), || {}).await
    }

    async fn spawn_waiter(
        q: &Arc<FeedbackQueue>,
        cancel: Arc<Notify>,
    ) -> tokio::task::JoinHandle<WaitOutcome> {
        let before = q.waits_started();
        let handle = tokio::spawn({
            let q = q.clone();
            async move { q.wait(Duration::from_secs(10), &cancel, || {}).await }
        });
        while q.waits_started() == before {
            tokio::task::yield_now().await;
        }
        handle
    }

    #[tokio::test]
    async fn returns_queued_items_immediately_and_dedups() {
        let q = FeedbackQueue::default();
        q.push([item("c1"), item("c2")]);
        let mut again = item("c1");
        again.comment = "edited".into();
        q.push([again]);
        let WaitOutcome::Items(items) = wait(&q, 5).await else {
            panic!("expected items")
        };
        assert_eq!(
            items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            ["c1", "c2"]
        );
        assert_eq!(items[0].comment, "edited");
        assert_eq!(q.len(), 0);
    }

    #[tokio::test]
    async fn zero_timeout_does_not_block() {
        assert_eq!(wait(&FeedbackQueue::default(), 0).await, WaitOutcome::TimedOut);
    }

    #[tokio::test(start_paused = true)]
    async fn times_out_empty() {
        assert_eq!(wait(&FeedbackQueue::default(), 60).await, WaitOutcome::TimedOut);
    }

    #[tokio::test]
    async fn wakes_up_on_push() {
        let q = Arc::new(FeedbackQueue::default());
        let waiter = spawn_waiter(&q, Arc::new(Notify::new())).await;
        q.push([item("c7")]);
        assert_eq!(ids(&waiter.await.unwrap()), ["c7"]);
        assert_eq!(q.listeners(), 0);
    }

    #[tokio::test]
    async fn newer_wait_supersedes_older_ones() {
        let q = Arc::new(FeedbackQueue::default());
        let stale = spawn_waiter(&q, Arc::new(Notify::new())).await;
        let fresh = spawn_waiter(&q, Arc::new(Notify::new())).await;
        assert_eq!(stale.await.unwrap(), WaitOutcome::Superseded);
        q.push([item("c1")]);
        assert_eq!(ids(&fresh.await.unwrap()), ["c1"]);
    }

    #[tokio::test]
    async fn cancelled_wait_leaves_comments_queued() {
        let q = Arc::new(FeedbackQueue::default());
        let cancel = Arc::new(Notify::new());
        let waiter = spawn_waiter(&q, cancel.clone()).await;
        cancel.notify_one();
        assert_eq!(waiter.await.unwrap(), WaitOutcome::Cancelled);
        q.push([item("c2")]);
        assert_eq!(ids(&wait(&q, 1).await), ["c2"]);
    }

    #[tokio::test]
    async fn closing_releases_waiters() {
        let q = Arc::new(FeedbackQueue::default());
        let waiter = spawn_waiter(&q, Arc::new(Notify::new())).await;
        q.close();
        assert_eq!(waiter.await.unwrap(), WaitOutcome::Closed);
    }

    /// S3: Closing or superseding during `BATCH_GRACE` returns immediately without waiting 300ms.
    #[tokio::test]
    async fn supersede_and_close_break_batch_grace_immediately() {
        let q = Arc::new(FeedbackQueue::default());
        let first = spawn_waiter(&q, Arc::new(Notify::new())).await;
        q.push([item("c1")]);
        // Wait briefly so `first` enters BATCH_GRACE, then supersede it
        tokio::time::sleep(Duration::from_millis(15)).await;
        let t0 = std::time::Instant::now();
        let second = spawn_waiter(&q, Arc::new(Notify::new())).await;
        assert_eq!(first.await.unwrap(), WaitOutcome::Superseded);
        assert!(
            t0.elapsed() < Duration::from_millis(150),
            "superseded waiter must exit BATCH_GRACE immediately"
        );
        // Items are still preserved for the newer waiter
        assert_eq!(ids(&second.await.unwrap()), ["c1"]);
    }

    #[test]
    fn deserializes_frontend_payload() {
        let json = r#"{"id":"c1","kind":"cells","page":2,"pageName":"Infra","action":"relabel",
            "replacement":"Gateway","comment":"","cells":[{"id":"api","kind":"vertex","label":"API",
            "bounds":[1,2,3,4]}]}"#;
        let it: FeedbackItem = serde_json::from_str(json).unwrap();
        assert_eq!(it.kind, FeedbackKind::Cells);
        assert_eq!(it.action, Action::Relabel);
        assert_eq!(it.cells[0].bounds, Some([1.0, 2.0, 3.0, 4.0]));
        let general: FeedbackItem =
            serde_json::from_str(r#"{"id":"c2","kind":"general","comment":"hi"}"#).unwrap();
        assert_eq!(general.action, Action::Comment);
    }
}
