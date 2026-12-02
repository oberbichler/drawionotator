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

/// What the tab menu does with a diagram's file.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Reveal {
    /// Show it in Finder / Explorer / the file manager.
    Folder,
    /// Open it with the system's default app (e.g. draw.io desktop).
    App,
}

/// Show a tab's file in the file manager, or open it with its default app.
#[tauri::command]
pub fn reveal_document(session: SessionState<'_>, doc: DocId, how: Reveal) -> Result<(), String> {
    let path = self::doc(&session, doc)?
        .path()
        .ok_or_else(|| "the diagram has no file".to_owned())?;
    reveal_command(&path, how)
        .spawn()
        .map(drop)
        .map_err(|e| format!("could not open {}: {e}", path.display()))
}

/// The platform's command for [`reveal_document`].
fn reveal_command(path: &std::path::Path, how: Reveal) -> std::process::Command {
    #[cfg(target_os = "macos")]
    {
        let mut c = std::process::Command::new("open");
        if matches!(how, Reveal::Folder) {
            c.arg("-R");
        }
        c.arg(path);
        c
    }
    #[cfg(windows)]
    {
        let mut c = std::process::Command::new("explorer");
        match how {
            Reveal::Folder => c.arg(format!("/select,{}", path.display())),
            Reveal::App => c.arg(path),
        };
        c
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let mut c = std::process::Command::new("xdg-open");
        match how {
            Reveal::Folder => c.arg(path.parent().unwrap_or(path)),
            Reveal::App => c.arg(path),
        };
        c
    }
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
