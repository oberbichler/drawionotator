//! One open diagram (= one tab): file watching, validation and the feedback
//! queue between the user and the agent working on it.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use serde_json::json;

use crate::diagram::{self, Diagram};
use crate::edit::{self, EditOp, EditOutcome, PageRef};
use crate::events::{Emitter, name};
use crate::feedback::{FeedbackItem, FeedbackQueue, WaitOutcome};

/// Identifier of a document/tab, stable for the lifetime of the app.
pub type DocId = u64;

/// Debounce for file system events (editors write in several steps).
const RELOAD_DEBOUNCE: Duration = Duration::from_millis(120);
/// Delivered comments kept for `get_comments` (newest last).
const HISTORY_LIMIT: usize = 200;

/// Snapshot of one document for UI and agent.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocStatus {
    pub id: DocId,
    pub path: Option<String>,
    /// Why the file cannot be shown as is (invalid XML, dangling references…).
    pub error: Option<String>,
    pub version: u64,
    /// Agents currently blocked in `wait_for_feedback` for this document.
    pub listeners: usize,
    /// Names of those agents, as far as they told us (MCP `clientInfo`).
    pub agents: Vec<String>,
    /// Comments waiting to be fetched by the agent.
    pub pending: usize,
    /// 1-based page the user is looking at.
    pub current_page: u32,
    pub pages: Vec<String>,
    /// Some page is stored compressed (not editable as XML).
    pub compressed: bool,
}

/// Result of [`Document::open`].
#[derive(Debug, Clone)]
pub struct Opened {
    pub path: PathBuf,
    pub pages: Vec<String>,
    pub cells: usize,
    pub compressed: bool,
    pub error: Option<String>,
}

/// Why `wait_for_feedback` returned without comments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WaitEnd {
    TimedOut,
    /// The user closed the tab: the review is over.
    Closed,
    /// drawionotator quit (update, restart, logout) — not a sign the review is over.
    Quit,
    /// A newer `wait_for_feedback` for this document took over: from the
    /// same agent session (`by` is `None`) or from another one (its name).
    Superseded {
        by: Option<String>,
    },
    Cancelled,
}

#[derive(Debug, Default)]
struct Inner {
    path: Option<PathBuf>,
    watcher: Option<RecommendedWatcher>,
    /// File content as last read from disk.
    xml: String,
    /// Last content that parsed — what the viewer shows while the file is broken.
    good_xml: Option<String>,
    diagram: Option<Arc<Diagram>>,
    error: Option<String>,
    current_page: u32,
}

/// Called whenever the document's status changed (to refresh the UI).
pub type OnChange = Arc<dyn Fn() + Send + Sync>;

/// Who is waiting in `wait_for_feedback`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Waiter {
    /// Agent session id.
    pub client: Option<String>,
    /// Agent name for the UI.
    pub name: Option<String>,
}

/// Shared state for a document's single debounced file-reload worker thread.
#[derive(Debug, Default)]
struct ReloadState {
    /// Next debounce deadline (`None` = idle).
    pending_at: Option<Instant>,
    /// Whether the single worker thread has been spawned.
    worker_started: bool,
    /// Set on [`Document::close`] so the worker exits cleanly.
    stopped: bool,
}

/// Removes a waiter when its wait ends (also if the call is dropped) and emits
/// one consistent status update after both `listeners` and `waiters` are updated.
struct WaiterGuard<'a> {
    doc: &'a Document,
    token: u64,
}

impl Drop for WaiterGuard<'_> {
    fn drop(&mut self) {
        self.doc.waiters.lock().unwrap().retain(|(t, _)| *t != self.token);
        self.doc.changed();
    }
}

pub struct Document {
    pub id: DocId,
    pub feedback: FeedbackQueue,
    /// Comments already handed to the agent, so it can fetch full details later.
    history: Mutex<std::collections::VecDeque<FeedbackItem>>,
    inner: Mutex<Inner>,
    emitter: Arc<Emitter>,
    on_change: OnChange,
    version: AtomicU64,
    /// Single coalescing debouncer for filesystem events (avoids spawning a thread per event).
    reload: Arc<(Mutex<ReloadState>, Condvar)>,
    /// Agents in `wait_for_feedback`, oldest first, with a token per wait.
    waiters: Mutex<Vec<(u64, Waiter)>>,
    /// The newest wait's agent: who superseded the older ones.
    latest_waiter: Mutex<Waiter>,
    next_wait: AtomicU64,
    /// Closed because the app quits, not because the user closed the tab.
    quitting: AtomicBool,
    /// Serializes reading the file + loading it against saving (check + write
    /// + load), so a slow reload can never bring back an older version.
    io: Mutex<()>,
    /// Cells the user changed in the viewer's editor since the agent last
    /// heard about it (`None`: no edits).
    user_edits: Mutex<Option<std::collections::BTreeSet<String>>>,
}

impl std::fmt::Debug for Document {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Document")
            .field("status", &self.status())
            .finish_non_exhaustive()
    }
}

impl Document {
    pub fn new(id: DocId, emitter: Arc<Emitter>, on_change: OnChange) -> Arc<Self> {
        Arc::new(Self {
            id,
            feedback: FeedbackQueue::default(),
            history: Mutex::default(),
            inner: Mutex::new(Inner::default()),
            emitter,
            on_change,
            version: AtomicU64::new(0),
            reload: Arc::new((Mutex::new(ReloadState::default()), Condvar::new())),
            waiters: Mutex::default(),
            latest_waiter: Mutex::default(),
            next_wait: AtomicU64::new(0),
            quitting: AtomicBool::new(false),
            user_edits: Mutex::default(),
            io: Mutex::default(),
        })
    }

    pub fn status(&self) -> DocStatus {
        let inner = self.inner.lock().unwrap();
        let mut agents: Vec<String> = self
            .waiters
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(_, w)| w.name.clone())
            .collect();
        agents.sort();
        agents.dedup();
        DocStatus {
            id: self.id,
            path: inner.path.as_ref().map(|p| p.display().to_string()),
            error: inner.error.clone(),
            version: self.version.load(Ordering::SeqCst),
            listeners: self.feedback.listeners(),
            agents,
            pending: self.feedback.len(),
            current_page: inner.current_page,
            pages: inner
                .diagram
                .as_deref()
                .map(Diagram::page_names)
                .unwrap_or_default(),
            compressed: inner.diagram.as_deref().is_some_and(Diagram::compressed),
        }
    }

    pub fn path(&self) -> Option<PathBuf> {
        self.inner.lock().unwrap().path.clone()
    }

    /// Path as the agent should pass it.
    pub fn display_path(&self) -> String {
        self.path().map(|p| p.display().to_string()).unwrap_or_default()
    }

    /// Does the canonical `path` refer to this document?
    pub fn matches(&self, path: &Path) -> bool {
        self.inner.lock().unwrap().path.as_deref() == Some(path)
    }

    /// The diagram as last parsed successfully (what the viewer shows).
    pub fn xml(&self) -> Option<String> {
        self.inner.lock().unwrap().good_xml.clone()
    }

    /// What the viewer shows and the version it belongs to (for [`Self::save`]).
    pub fn snapshot(&self) -> Option<(String, u64)> {
        let inner = self.inner.lock().unwrap();
        let xml = inner.good_xml.clone()?;
        Some((xml, self.version.load(Ordering::SeqCst)))
    }

    pub fn diagram(&self) -> Option<Arc<Diagram>> {
        self.inner.lock().unwrap().diagram.clone()
    }

    pub fn error(&self) -> Option<String> {
        self.inner.lock().unwrap().error.clone()
    }

    pub fn set_view(&self, page: u32) {
        self.inner.lock().unwrap().current_page = page;
    }

    fn changed(&self) {
        (self.on_change)();
    }

    /// (Re)open the document from a canonical path.
    pub fn open(self: &Arc<Self>, path: &Path) -> Result<Opened, String> {
        let xml = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let parsed = diagram::parse(&xml);
        if let Err(e) = &parsed {
            // never opened before: there is nothing to show
            if self.xml().is_none() {
                return Err(format!("{} cannot be opened: {e}", path.display()));
            }
        }
        let watcher = self.watch_file(path)?;
        {
            let mut inner = self.inner.lock().unwrap();
            inner.path = Some(path.to_path_buf());
            inner.watcher = Some(watcher);
            if inner.current_page == 0 {
                inner.current_page = 1;
            }
        }
        self.load_parsed(xml, Some(parsed));
        let version = self.version.fetch_add(1, Ordering::SeqCst) + 1;
        self.emitter.emit(
            name::DIAGRAM_OPENED,
            json!({ "doc": self.id, "path": path.display().to_string(), "version": version }),
        );
        self.changed();
        let inner = self.inner.lock().unwrap();
        let (pages, cells, compressed) = inner.diagram.as_deref().map_or_else(
            || (Vec::new(), 0, false),
            |d| {
                (
                    d.page_names(),
                    d.pages.iter().map(|p| p.cells.len()).sum(),
                    d.compressed(),
                )
            },
        );
        Ok(Opened {
            path: path.to_path_buf(),
            pages,
            cells,
            compressed,
            error: inner.error.clone(),
        })
    }

    /// Parse and validate new file content. Returns whether it differs from before.
    fn load(&self, xml: String) -> bool {
        self.load_parsed(xml, None)
    }

    /// Store already-parsed (or lazily parsed) XML content and emit validation status.
    fn load_parsed(&self, xml: String, parsed: Option<Result<Diagram, String>>) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if inner.good_xml.is_some() && inner.xml == xml {
            return false;
        }
        let parsed = parsed.unwrap_or_else(|| diagram::parse(&xml));
        let error = match parsed {
            Ok(d) => {
                let problems = d.problems();
                inner.diagram = Some(Arc::new(d));
                inner.good_xml = Some(xml.clone());
                (!problems.is_empty()).then(|| problems.join("\n"))
            }
            Err(e) => Some(e),
        };
        inner.xml = xml;
        inner.error.clone_from(&error);
        drop(inner);
        self.emitter.emit(
            name::VALIDATED,
            json!({ "doc": self.id, "ok": error.is_none(), "error": error }),
        );
        true
    }

    /// Read the file now; if it changed, reload the viewer. Returns whether it changed.
    fn sync_from_disk(&self) -> bool {
        let Some(path) = self.path() else { return false };
        let io = self.io.lock().unwrap();
        let Ok(xml) = std::fs::read_to_string(&path) else {
            return false;
        };
        let loaded = self.load(xml);
        drop(io);
        if !loaded {
            return false;
        }
        let version = self.version.fetch_add(1, Ordering::SeqCst) + 1;
        self.emitter.emit(
            name::DIAGRAM_CHANGED,
            json!({ "doc": self.id, "path": path.display().to_string(), "version": version }),
        );
        self.changed();
        true
    }

    /// Watch the file's directory (editors may replace the file atomically).
    fn watch_file(self: &Arc<Self>, path: &Path) -> Result<RecommendedWatcher, String> {
        let dir = path.parent().ok_or("file has no parent directory")?;
        let file_name = path.file_name().map(std::ffi::OsStr::to_os_string);
        let doc = Arc::downgrade(self);
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(event) = res else { return };
            if matches!(event.kind, notify::EventKind::Access(_)) {
                return;
            }
            if event.paths.iter().any(|p| p.file_name() == file_name.as_deref())
                && let Some(doc) = doc.upgrade()
            {
                doc.schedule_reload();
            }
        })
        .map_err(|e| e.to_string())?;
        watcher
            .watch(dir, RecursiveMode::NonRecursive)
            .map_err(|e| e.to_string())?;
        Ok(watcher)
    }

    /// Debounce change events on one reusable worker thread per document and wait
    /// for a stable file size, then reload.
    fn schedule_reload(self: &Arc<Self>) {
        let (lock, cv) = &*self.reload;
        let should_spawn = {
            let mut state = lock.lock().unwrap();
            if state.stopped {
                return;
            }
            state.pending_at = Some(Instant::now() + RELOAD_DEBOUNCE);
            cv.notify_one();
            if state.worker_started {
                false
            } else {
                state.worker_started = true;
                true
            }
        };
        if !should_spawn {
            return;
        }
        let weak = Arc::downgrade(self);
        let reload = Arc::clone(&self.reload);
        std::thread::spawn(move || {
            let (lock, cv) = &*reload;
            loop {
                let mut state = lock.lock().unwrap();
                loop {
                    if state.stopped {
                        return;
                    }
                    let Some(deadline) = state.pending_at else {
                        state = cv.wait(state).unwrap();
                        continue;
                    };
                    let now = Instant::now();
                    if now >= deadline {
                        state.pending_at = None;
                        break;
                    }
                    let (guard, _) = cv.wait_timeout(state, deadline - now).unwrap();
                    state = guard;
                }
                drop(state);

                let Some(doc) = weak.upgrade() else {
                    return;
                };
                let Some(path) = doc.path() else {
                    continue;
                };
                // Wait briefly for a stable non-zero file size; abort early if a newer
                // filesystem event arrives or the document is closed.
                let mut last = None;
                let mut superseded = false;
                for _ in 0..20 {
                    let len = std::fs::metadata(&path).map(|m| m.len()).ok();
                    if len.is_some_and(|l| l > 0) && len == last {
                        break;
                    }
                    last = len;
                    let state = lock.lock().unwrap();
                    let (state, _) = cv
                        .wait_timeout_while(state, Duration::from_millis(60), |s| {
                            !s.stopped && s.pending_at.is_none()
                        })
                        .unwrap();
                    if state.stopped {
                        return;
                    }
                    if state.pending_at.is_some() {
                        superseded = true;
                        break;
                    }
                }
                if !superseded {
                    let still_idle = {
                        let s = lock.lock().unwrap();
                        !s.stopped && s.pending_at.is_none()
                    };
                    if still_idle {
                        doc.sync_from_disk();
                    }
                }
            }
        });
    }

    /// After an agent's edit: make sure the viewer shows the file as it is now
    /// and return the current validation error.
    pub async fn settle(self: &Arc<Self>) -> Option<String> {
        let doc = Arc::clone(self);
        let _ = tokio::task::spawn_blocking(move || doc.sync_from_disk()).await;
        self.error().as_ref()?;
        // If the file looks broken right now, give editors that write in several
        // steps a brief moment to finish before reporting an error.
        tokio::time::sleep(Duration::from_millis(150)).await;
        let doc = Arc::clone(self);
        let _ = tokio::task::spawn_blocking(move || doc.sync_from_disk()).await;
        self.error()
    }

    /// Write the user's edit from the viewer. `base` is the version the edit
    /// started from: if the file changed since (e.g. the agent edited it), the
    /// save is refused with an error starting with `conflict` unless `force`.
    /// Returns the new version. `changed` are the ids of the edited cells,
    /// reported to the agent with its next result.
    pub fn save(&self, xml: &str, base: u64, changed: &[String], force: bool) -> Result<u64, String> {
        let path = self.path().ok_or("document has no file")?;
        let parsed =
            diagram::parse(xml).map_err(|e| format!("not saved, the diagram would be invalid: {e}"))?;
        let io = self.io.lock().unwrap();
        if !force {
            let on_disk = std::fs::read_to_string(&path).unwrap_or_default();
            let (loaded, shown) = {
                let inner = self.inner.lock().unwrap();
                (inner.xml.clone(), inner.good_xml.clone())
            };
            // the viewer edits what it shows: if the file on disk is newer — even a
            // broken version the viewer does not show — saving would overwrite it
            if self.version.load(Ordering::SeqCst) != base
                || on_disk != loaded
                || shown.as_deref() != Some(&*loaded)
            {
                return Err("conflict: the file was changed on disk".into());
            }
        }
        write_atomic(&path, xml).map_err(|e| format!("{}: {e}", path.display()))?;
        self.load_parsed(xml.to_owned(), Some(Ok(parsed)));
        drop(io);
        let version = self.version.fetch_add(1, Ordering::SeqCst) + 1;
        self.user_edits
            .lock()
            .unwrap()
            .get_or_insert_with(Default::default)
            .extend(changed.iter().cloned());
        self.changed();
        Ok(version)
    }

    /// Cells the user edited since the last call (`None`: no edits).
    pub fn take_user_edits(&self) -> Option<Vec<String>> {
        self.user_edits
            .lock()
            .unwrap()
            .take()
            .map(|ids| ids.into_iter().collect())
    }

    /// Rewrite compressed pages as plain XML. Returns whether the file changed.
    pub fn uncompress(&self) -> Result<bool, String> {
        let path = self.path().ok_or("document has no file")?;
        let loaded = {
            let _io = self.io.lock().unwrap();
            let xml = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
            let Some(plain) = diagram::uncompress_file(&xml)? else {
                return Ok(false);
            };
            write_atomic(&path, &plain).map_err(|e| format!("{}: {e}", path.display()))?;
            self.load(plain)
        };
        if loaded {
            let version = self.version.fetch_add(1, Ordering::SeqCst) + 1;
            self.emitter.emit(
                name::DIAGRAM_CHANGED,
                json!({ "doc": self.id, "path": path.display().to_string(), "version": version }),
            );
            self.changed();
        }
        Ok(true)
    }

    /// Apply a batch of structured edit operations atomically under the document I/O lock.
    ///
    /// Reads the latest file on disk first, validates the edited XML before writing,
    /// writes atomically, updates in-memory state without re-parsing, and reloads the viewer.
    pub fn apply_edits(&self, default_page: Option<&PageRef>, ops: &[EditOp]) -> Result<EditOutcome, String> {
        let path = self.path().ok_or("document has no file")?;
        let current_page = self.inner.lock().unwrap().current_page.max(1);
        let fallback_page = PageRef::Number(current_page);
        let page_ref = default_page.unwrap_or(&fallback_page);
        let outcome = {
            let _io = self.io.lock().unwrap();
            let xml = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
            let outcome = edit::apply(&xml, Some(page_ref), ops)?;
            let parsed = diagram::parse(&outcome.xml)
                .map_err(|e| format!("edit produced invalid XML (rolled back): {e}"))?;
            let problems = parsed.problems();
            if !problems.is_empty() {
                return Err(format!(
                    "edit produced structural problems (rolled back):\n{}",
                    problems.join("\n")
                ));
            }
            write_atomic(&path, &outcome.xml).map_err(|e| format!("{}: {e}", path.display()))?;
            self.load_parsed(outcome.xml.clone(), Some(Ok(parsed)));
            outcome
        };
        let version = self.version.fetch_add(1, Ordering::SeqCst) + 1;
        self.emitter.emit(
            name::DIAGRAM_CHANGED,
            json!({ "doc": self.id, "path": path.display().to_string(), "version": version }),
        );
        self.changed();
        Ok(outcome)
    }

    /// Queue comments from the UI (with the cells' line numbers in the file).
    pub fn submit(&self, mut items: Vec<FeedbackItem>) {
        if let Some(d) = self.diagram() {
            for item in &mut items {
                for cell in &mut item.cells {
                    cell.line = d.cell(item.page, &cell.id).and_then(|c| c.line);
                }
            }
        }
        self.feedback.push(items);
        self.changed();
    }

    /// Block until the user sends feedback, `timeout` elapses, the tab is
    /// closed, `cancel` fires or a newer wait for this document starts.
    #[cfg(test)]
    pub async fn wait_for_feedback(
        &self,
        timeout: Duration,
        cancel: &tokio::sync::Notify,
    ) -> Result<Vec<FeedbackItem>, WaitEnd> {
        self.wait_for_feedback_as(timeout, cancel, Waiter::default())
            .await
    }

    /// Block until the user sends feedback, `timeout` elapses, the tab is
    /// closed, `cancel` fires or a newer wait for this document starts.
    /// `waiter` is the agent (shown in the UI; tells a superseded wait whether
    /// another agent took over).
    pub async fn wait_for_feedback_as(
        &self,
        timeout: Duration,
        cancel: &tokio::sync::Notify,
        waiter: Waiter,
    ) -> Result<Vec<FeedbackItem>, WaitEnd> {
        let token = self.next_wait.fetch_add(1, Ordering::SeqCst);
        *self.latest_waiter.lock().unwrap() = waiter.clone();
        self.waiters.lock().unwrap().push((token, waiter.clone()));
        let guard = WaiterGuard { doc: self, token };
        let outcome = self.feedback.wait(timeout, cancel, || self.changed()).await;
        // WaiterGuard::drop removes the waiter and emits one consistent status update
        drop(guard);
        let items = match outcome {
            WaitOutcome::Items(items) => items,
            WaitOutcome::TimedOut => return Err(WaitEnd::TimedOut),
            WaitOutcome::Closed if self.quitting.load(Ordering::SeqCst) => return Err(WaitEnd::Quit),
            WaitOutcome::Closed => return Err(WaitEnd::Closed),
            WaitOutcome::Superseded => {
                let latest = self.latest_waiter.lock().unwrap().clone();
                let by = (latest.client != waiter.client)
                    .then(|| latest.name.unwrap_or_else(|| "another agent".to_owned()));
                return Err(WaitEnd::Superseded { by });
            }
            WaitOutcome::Cancelled => return Err(WaitEnd::Cancelled),
        };
        {
            let mut history = self.history.lock().unwrap();
            history.extend(items.iter().cloned());
            let excess = history.len().saturating_sub(HISTORY_LIMIT);
            history.drain(..excess);
        }
        let ids: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
        self.emitter
            .emit(name::FEEDBACK_DELIVERED, json!({ "doc": self.id, "ids": ids }));
        Ok(items)
    }

    /// Put comments back that were handed out but never reached the agent
    /// (an MCP task result nobody fetched). They come before newer comments.
    pub fn requeue(&self, items: Vec<FeedbackItem>) {
        if items.is_empty() || self.feedback.is_closed() {
            return;
        }
        self.feedback.push_front(items);
        self.changed();
    }

    /// Delivered comments with these ids (latest version of each), in the requested order.
    pub fn delivered(&self, ids: &[String]) -> Vec<FeedbackItem> {
        let history = self.history.lock().unwrap();
        ids.iter()
            .filter_map(|id| history.iter().rev().find(|i| &i.id == id).cloned())
            .collect()
    }

    /// Show an agent message in the UI, mark comments as resolved and
    /// highlight the cells the agent touched.
    pub fn agent_message(&self, message: &str, resolved: &[String], highlight: &[String]) {
        self.emitter.emit(
            name::AGENT_MESSAGE,
            json!({ "doc": self.id, "message": message, "resolved": resolved, "highlight": highlight }),
        );
    }

    /// Stop because the app quits: waiting agents are told to come back.
    pub fn quit(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        self.close();
    }

    /// Stop watching and release waiting agents.
    pub fn close(&self) {
        self.feedback.close();
        self.inner.lock().unwrap().watcher = None;
        let (lock, cv) = &*self.reload;
        lock.lock().unwrap().stopped = true;
        cv.notify_all();
    }
}

/// Replace the file in one step, so watchers (and the agent) never read half
/// a diagram. The new file keeps the old one's permissions.
fn write_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let tmp = path.with_file_name(format!(".{name}.drawionotator-tmp"));
    std::fs::write(&tmp, content)?;
    let result = std::fs::metadata(path)
        .and_then(|m| std::fs::set_permissions(&tmp, m.permissions()))
        .or_else(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                Ok(())
            } else {
                Err(e)
            }
        })
        .and_then(|()| std::fs::rename(&tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagram::SAMPLE;
    use crate::events::RecordingSink;
    use crate::feedback::{CellRef, FeedbackKind, item};
    use std::time::Instant;

    fn doc() -> (Arc<Document>, Arc<RecordingSink>) {
        let sink = Arc::new(RecordingSink::default());
        let emitter = Arc::new(Emitter::default());
        emitter.set(sink.clone());
        (Document::new(1, emitter, Arc::new(|| {})), sink)
    }

    fn file(dir: &tempfile::TempDir, content: &str) -> PathBuf {
        let p = dir.path().join("a.drawio");
        std::fs::write(&p, content).unwrap();
        p.canonicalize().unwrap()
    }

    fn wait_until(mut f: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !f() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(30));
        }
        f()
    }

    #[test]
    fn opens_and_reports_pages() {
        let (doc, sink) = doc();
        let dir = tempfile::tempdir().unwrap();
        let opened = doc.open(&file(&dir, SAMPLE)).unwrap();
        assert_eq!(opened.pages, ["Overview"]);
        assert_eq!(opened.cells, 5);
        assert!(opened.error.is_none());
        assert_eq!(sink.last(name::DIAGRAM_OPENED).unwrap()["version"], 1);
        assert_eq!(doc.status().current_page, 1);
    }

    #[test]
    fn refuses_to_open_garbage() {
        let (doc, _) = doc();
        let dir = tempfile::tempdir().unwrap();
        assert!(
            doc.open(&file(&dir, "<mxfile>"))
                .unwrap_err()
                .contains("cannot be opened")
        );
    }

    #[test]
    fn reloads_on_change_and_keeps_last_good_version() {
        let (doc, sink) = doc();
        let dir = tempfile::tempdir().unwrap();
        let path = file(&dir, SAMPLE);
        doc.open(&path).unwrap();

        std::fs::write(&path, SAMPLE.replace("Postgres", "MySQL")).unwrap();
        assert!(wait_until(|| sink.last(name::DIAGRAM_CHANGED).is_some()));
        assert!(doc.xml().unwrap().contains("MySQL"));

        std::fs::write(&path, "<mxfile><diagram").unwrap();
        assert!(wait_until(|| doc.error().is_some()));
        assert!(doc.error().unwrap().contains("invalid XML"));
        assert!(
            doc.xml().unwrap().contains("MySQL"),
            "viewer keeps the last good diagram"
        );
        assert_eq!(sink.last(name::VALIDATED).unwrap()["ok"], false);
    }

    #[tokio::test]
    async fn settle_picks_up_an_edit_right_away() {
        let (doc, _) = doc();
        let dir = tempfile::tempdir().unwrap();
        let path = file(&dir, SAMPLE);
        doc.open(&path).unwrap();
        std::fs::write(&path, SAMPLE.replace(r#"target="db""#, r#"target="gone""#)).unwrap();
        let err = doc.settle().await.unwrap();
        assert!(err.contains("target `gone`"), "{err}");
    }

    #[test]
    fn saves_user_edits_and_detects_conflicts() {
        let (doc, sink) = doc();
        let dir = tempfile::tempdir().unwrap();
        let path = file(&dir, SAMPLE);
        doc.open(&path).unwrap();
        let (_, base) = doc.snapshot().unwrap();

        let edited = SAMPLE.replace("Postgres", "MySQL");
        let v = doc.save(&edited, base, &["db".into()], false).unwrap();
        assert_eq!(v, base + 1);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), edited);
        assert_eq!(doc.snapshot().unwrap(), (edited.clone(), v));
        assert_eq!(doc.take_user_edits(), Some(vec!["db".to_owned()]));
        assert_eq!(doc.take_user_edits(), None, "reported once");
        // our own write must not make the viewer reload
        std::thread::sleep(Duration::from_millis(600));
        assert!(sink.last(name::DIAGRAM_CHANGED).is_none());

        // a stale base (the agent changed the file meanwhile) is refused …
        assert!(
            doc.save(SAMPLE, base, &[], false)
                .unwrap_err()
                .starts_with("conflict")
        );
        // … and so is a change on disk the viewer has not picked up yet
        std::fs::write(&path, SAMPLE.replace("Postgres", "Oracle")).unwrap();
        assert!(
            doc.save(&edited, v, &[], false)
                .unwrap_err()
                .starts_with("conflict")
        );
        // unless the user chose to keep their version
        doc.save(&edited, v, &[], true).unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("MySQL"));
        // invalid diagrams are never written
        assert!(
            doc.save("<mxfile>", 0, &[], true)
                .unwrap_err()
                .contains("invalid")
        );
        assert!(!dir.path().join(".a.drawio.drawionotator-tmp").exists());
    }

    /// Regression: the viewer shows the last valid version while the agent's newer
    /// file is broken; saving must not silently overwrite the agent's file.
    #[test]
    fn saving_over_a_broken_newer_file_is_a_conflict() {
        let (doc, _) = doc();
        let dir = tempfile::tempdir().unwrap();
        let path = file(&dir, SAMPLE);
        doc.open(&path).unwrap();
        std::fs::write(&path, "<mxfile><diagram").unwrap();
        assert!(doc.sync_from_disk());
        let (shown, base) = doc.snapshot().unwrap();
        assert_eq!(shown, SAMPLE, "the viewer keeps the last valid version");
        let err = doc
            .save(&shown.replace("Postgres", "MySQL"), base, &[], false)
            .unwrap_err();
        assert!(err.starts_with("conflict"), "{err}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "<mxfile><diagram");
    }

    #[cfg(unix)]
    #[test]
    fn saving_keeps_file_permissions() {
        use std::os::unix::fs::PermissionsExt as _;
        let (doc, _) = doc();
        let dir = tempfile::tempdir().unwrap();
        let path = file(&dir, SAMPLE);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        doc.open(&path).unwrap();
        let (xml, base) = doc.snapshot().unwrap();
        doc.save(&xml.replace("Postgres", "MySQL"), base, &[], false)
            .unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[tokio::test]
    async fn requeued_comments_come_first() {
        let (doc, _) = doc();
        doc.submit(vec![item("c2")]);
        doc.requeue(vec![item("c1")]);
        let items = doc
            .wait_for_feedback(Duration::from_secs(1), &tokio::sync::Notify::new())
            .await
            .unwrap();
        assert_eq!(
            items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            ["c1", "c2"]
        );
    }

    #[test]
    fn submitted_cells_get_line_numbers() {
        let (doc, _) = doc();
        let dir = tempfile::tempdir().unwrap();
        doc.open(&file(&dir, SAMPLE)).unwrap();
        let mut c = item("c1");
        c.kind = FeedbackKind::Cells;
        c.page = 1;
        c.cells = vec![CellRef {
            id: "e1".into(),
            ..CellRef::default()
        }];
        doc.submit(vec![c]);
        assert_eq!(doc.feedback.drain()[0].cells[0].line, Some(15));
    }

    /// P7: A burst of reload events reuses one debouncer worker and stops cleanly on `close()`.
    #[test]
    fn reload_burst_coalesces_on_single_worker() {
        let (doc, sink) = doc();
        let dir = tempfile::tempdir().unwrap();
        let path = file(&dir, SAMPLE);
        doc.open(&path).unwrap();
        sink.0.lock().unwrap().clear();

        for i in 0..25 {
            std::fs::write(&path, SAMPLE.replace("Postgres", &format!("DB-{i}"))).unwrap();
            doc.schedule_reload();
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(wait_until(|| doc.xml().is_some_and(|x| x.contains("DB-24"))));
        let reloads = sink
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|(ev, _)| ev == name::DIAGRAM_CHANGED)
            .count();
        assert!(reloads <= 2, "expected coalesced reloads, got {reloads}");
        doc.close();
        assert!(doc.reload.0.lock().unwrap().stopped);
    }
}
