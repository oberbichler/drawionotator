//! Tauri commands invoked by the viewer UI (`src/backend.ts`).

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::document::{DocId, Document};
use crate::feedback::FeedbackItem;
use crate::session::{Session, Status};

type SessionState<'a> = State<'a, Arc<Session>>;

fn doc(session: &Session, id: DocId) -> Result<Arc<Document>, String> {
    session
        .document(id)
        .ok_or_else(|| format!("document {id} is not open"))
}

/// Open a diagram chosen in the UI (dialog or drag & drop). Returns the id of its tab.
#[tauri::command]
pub async fn open_document(session: SessionState<'_>, path: String) -> Result<DocId, String> {
    let session = Arc::clone(&session);
    tauri::async_runtime::spawn_blocking(move || session.open(&path))
        .await
        .map_err(|e| e.to_string())?
        .map(|(doc, _)| doc.id)
}

/// Close a tab.
#[tauri::command]
pub fn close_document(session: SessionState<'_>, doc: DocId) {
    session.close(doc);
}

/// A diagram as the viewer shows it.
#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub xml: String,
    /// Pass back to [`save_diagram`] to detect concurrent changes.
    pub version: u64,
}

/// The diagram XML as last validated (the last good version while the file is broken).
#[tauri::command]
pub fn read_diagram(session: SessionState<'_>, doc: DocId) -> Result<Snapshot, String> {
    let (xml, version) = self::doc(&session, doc)?
        .snapshot()
        .ok_or("diagram not loaded yet")?;
    Ok(Snapshot { xml, version })
}

/// Save an edit made in the viewer. Fails with `conflict…` when the file
/// changed since `base` (unless `force`). Returns the new version.
#[tauri::command]
pub fn save_diagram(
    session: SessionState<'_>,
    doc: DocId,
    xml: String,
    base: u64,
    changed: Vec<String>,
    force: bool,
) -> Result<u64, String> {
    self::doc(&session, doc)?.save(&xml, base, &changed, force)
}

#[tauri::command]
pub fn get_status(session: SessionState<'_>) -> Status {
    session.status()
}

/// Queue comments for the agent working on `doc`.
#[tauri::command]
pub fn submit_feedback(
    session: SessionState<'_>,
    doc: DocId,
    items: Vec<FeedbackItem>,
) -> Result<(), String> {
    self::doc(&session, doc)?.submit(items);
    Ok(())
}

/// Page the user is looking at (1-based, reported to the agent).
#[tauri::command]
pub fn set_view(session: SessionState<'_>, doc: DocId, page: u32) {
    if let Some(d) = session.document(doc) {
        d.set_view(page);
        session.emit_status();
    }
}

/// Static information for the "connect your agent" menu.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: &'static str,
    /// Path of the running executable (for `<exe> --mcp`).
    pub executable: Option<String>,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        executable: std::env::current_exe().ok().map(|p| p.display().to_string()),
    }
}
