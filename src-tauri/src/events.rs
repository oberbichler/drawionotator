//! Events sent from the backend to the viewer UI.
//!
//! The core logic only depends on the [`EventSink`] trait, so it can be tested
//! without a running Tauri application.

use serde_json::Value;

/// Event names shared with the frontend (`src/backend.ts`).
pub mod name {
    /// A diagram was opened (or re-opened) — payload `{ doc, path, version }`.
    pub const DIAGRAM_OPENED: &str = "diagram-opened";
    /// The file on disk changed — payload `{ doc, path, version }`.
    pub const DIAGRAM_CHANGED: &str = "diagram-changed";
    /// A document tab was closed — payload `{ doc }`.
    pub const DOC_CLOSED: &str = "doc-closed";
    /// The UI should switch to this tab — payload `{ doc }`.
    pub const FOCUS: &str = "focus";
    /// The file was validated after a change — payload `{ doc, ok, error }`.
    pub const VALIDATED: &str = "validated";
    /// Server / agent status changed — payload [`crate::session::Status`].
    pub const STATUS: &str = "status";
    /// The agent fetched comments — payload `{ doc, ids }`.
    pub const FEEDBACK_DELIVERED: &str = "feedback-delivered";
    /// The agent replied — payload `{ doc, message, resolved, highlight }`.
    pub const AGENT_MESSAGE: &str = "agent-message";
}

/// Receiver for backend → UI notifications.
pub trait EventSink: Send + Sync + 'static {
    /// Emit an event to the UI.
    fn emit(&self, event: &str, payload: Value);

    /// Bring the viewer window to the front and update its title.
    fn reveal(&self, _title: &str) {}
}

impl EventSink for tauri::AppHandle {
    fn emit(&self, event: &str, payload: Value) {
        if let Err(err) = tauri::Emitter::emit(self, event, payload) {
            eprintln!("drawionotator: failed to emit {event}: {err}");
        }
    }

    fn reveal(&self, title: &str) {
        use tauri::Manager;
        if let Some(window) = self.get_webview_window("main") {
            let _ = window.set_title(title);
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

/// Shared, replaceable sink: documents keep a handle while the app connects
/// the real UI sink once it is ready.
pub struct Emitter {
    sink: std::sync::RwLock<std::sync::Arc<dyn EventSink>>,
}

impl Default for Emitter {
    fn default() -> Self {
        Self {
            sink: std::sync::RwLock::new(std::sync::Arc::new(NoopSink)),
        }
    }
}

impl std::fmt::Debug for Emitter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Emitter")
    }
}

impl Emitter {
    pub fn set(&self, sink: std::sync::Arc<dyn EventSink>) {
        *self.sink.write().unwrap() = sink;
    }

    fn sink(&self) -> std::sync::Arc<dyn EventSink> {
        self.sink.read().unwrap().clone()
    }

    pub fn emit(&self, event: &str, payload: Value) {
        self.sink().emit(event, payload);
    }

    pub fn reveal(&self, title: &str) {
        self.sink().reveal(title);
    }
}

/// Sink that drops all events (used before the app is ready and in tests).
#[derive(Debug, Default)]
pub struct NoopSink;

impl EventSink for NoopSink {
    fn emit(&self, _event: &str, _payload: Value) {}
}

/// Sink that records events, for assertions in tests.
#[cfg(test)]
#[derive(Debug, Default)]
pub struct RecordingSink(pub std::sync::Mutex<Vec<(String, Value)>>);

#[cfg(test)]
impl RecordingSink {
    /// Payload of the most recent event with this name.
    pub fn last(&self, event: &str) -> Option<Value> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(n, _)| n == event)
            .map(|(_, v)| v.clone())
    }
}

#[cfg(test)]
impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.0.lock().unwrap().push((event.to_owned(), payload));
    }
}
