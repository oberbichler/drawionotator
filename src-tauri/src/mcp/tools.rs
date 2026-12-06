//! MCP tools exposed to the agent.
//!
//! Several agents can work on several diagrams at once. A call is routed to a
//! document by its `path` argument (see [`Session::resolve`]), never by the
//! agent session: chats may share one MCP connection. Tool results always
//! repeat the path so that agents pass it along.

use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::Notify;

use super::text::{
    closed_note, compressed_note, details_content, error_note, feedback_content, quit_note, shorten, text,
    user_edit_note,
};
use crate::diagram::{Cell, Page};
use crate::document::{Document, WaitEnd, Waiter};
use crate::edit::{self, PageRef};
use crate::feedback::FeedbackItem;
use crate::session::Session;

/// Below the ~60 s after which MCP clients commonly abort a tool call: an
/// aborted wait surfaces as an error, and agents then often stop the loop.
/// An empty result just tells them to call again.
const DEFAULT_WAIT: Duration = Duration::from_secs(50);
const MAX_WAIT: Duration = Duration::from_hours(1);
/// Longest wait when running as an MCP task. The client polls, but Copilot
/// CLI fails a task that is still working after 600 s, so finish before that
/// with an empty result.
const TASK_WAIT: Duration = Duration::from_mins(9);

const PATH_PARAM: &str = "Diagram path, as returned by open_diagram";

#[allow(clippy::too_many_lines)]
pub fn definitions() -> Value {
    json!([
        {
            "name": "open_diagram",
            "title": "Open in drawionotator",
            "description": "Open a draw.io diagram in the drawionotator viewer. Use when the user says 'open in \
                drawionotator' / 'öffne in drawionotator' or wants to review a .drawio diagram. drawionotator \
                reloads it whenever the file changes. Then call wait_for_feedback.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path of the .drawio file" },
                    "uncompress": {
                        "type": "boolean",
                        "description": "Rewrite compressed pages as plain XML so you can edit them (default false)"
                    }
                },
                "required": ["path"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
        },
        {
            "name": "wait_for_feedback",
            "title": "Wait for drawionotator feedback",
            "description": "Block until the user comments in drawionotator; returns the comments (compact: page, \
                the selected cells with id, label, line in the file, bounds and style, the comment, and a small \
                screenshot for area comments and sketches — a sketch is drawn in red by the user and comes with the \
                cells each stroke, arrow or rectangle points at). Keep the entire review loop inside one turn: after \
                open_diagram, edit_diagram, reply, or an empty timeout result, call wait_for_feedback again \
                immediately without writing a chat reply or ending your turn (only stop when the user closes the \
                diagram or says they are done).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_PARAM },
                    "timeout_seconds": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Max wait in seconds (default 50; 0 = only fetch queued comments)"
                    }
                },
                "required": ["path"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        },
        {
            "name": "get_comments",
            "title": "Comment details",
            "description": "Full details of delivered comments: complete labels and styles, all cells in an area \
                and the full-resolution screenshot. Use only when the compact feedback is not enough.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": { "type": "array", "items": { "type": "string" }, "description": "Comment ids, e.g. [\"c3\"]" },
                    "path": { "type": "string", "description": PATH_PARAM }
                },
                "required": ["ids", "path"]
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "reply",
            "title": "Reply in drawionotator",
            "description": "After editing: show a short message to the user, mark comment ids as done and \
                highlight the cells you changed. Reports problems in the file — fix them before waiting again.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_PARAM },
                    "message": { "type": "string", "description": "One line, e.g. what you changed" },
                    "resolved_ids": { "type": "array", "items": { "type": "string" } },
                    "changed_cells": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Ids of cells you added or changed; they flash in the viewer"
                    }
                },
                "required": ["path", "message"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        },
        {
            "name": "edit_diagram",
            "title": "Batch-edit diagram",
            "description": "Apply structured batch edits atomically without reading/rewriting raw XML: faster, \
                XML-safe, preserves untouched cells/attributes and auto-validates. Ops: add_vertex, add_edge, \
                relabel, style (set/unset/replace on id or ids), geometry (x/y/w/h/dx/dy on id or ids), connect, \
                reparent (keep_position), group (wraps ids into a container/swimlane with z-order & relative coords), \
                ungroup, align (axis + optional distribute/gap), delete (cascades children & edges by default), \
                add_page. Pass `message` (and optional `resolved_ids`) to reply and flash changed cells in the same call.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_PARAM },
                    "page": { "description": "Default target page: 1-based number or page name (default: current page)" },
                    "ops": {
                        "type": "array",
                        "minItems": 1,
                        "description": "Operations applied in order, each an object with `op`: \
                            `add_vertex` {x,y,w?,h?,id?,label?,style?,parent?}, \
                            `add_edge` {source?,target?,id?,label?,style?,points?,parent?}, \
                            `relabel` {id,label}, \
                            `style` {id|ids,set?,unset?,replace?}, \
                            `geometry` {id|ids,x?,y?,w?,h?,dx?,dy?}, \
                            `connect` {id,source?,target?,points?}, \
                            `reparent` {id|ids,parent,keep_position?}, \
                            `group` {ids,id?,label?,style?,padding?}, \
                            `ungroup` {id}, \
                            `align` {ids,axis?,distribute?,gap?}, \
                            `delete` {ids,cascade?}, \
                            `add_page` {name,id?}",
                        "items": { "type": "object", "required": ["op"] }
                    },
                    "message": { "type": "string", "description": "Optional one-line reply shown to the user (saves a separate reply call)" },
                    "resolved_ids": { "type": "array", "items": { "type": "string" }, "description": "Comment ids to mark resolved" }
                },
                "required": ["path", "ops"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        },
        {
            "name": "inspect_diagram",
            "title": "Inspect diagram structure",
            "description": "Compact query over a diagram's pages, containers/groups, cells, bounds and edges \
                without reading raw XML. Ideal for large or complex diagrams: filter by `ids` (full neighborhood: \
                children + incoming/outgoing edges), `container`, `query` (id/label search), `area` ([x,y,w,h]), \
                or paginate with `offset`/`limit`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_PARAM },
                    "page": { "description": "1-based page number or page name (default: current page)" },
                    "ids": { "type": "array", "items": { "type": "string" }, "description": "Inspect specific cell ids with full details, children and connected edges" },
                    "container": { "type": "string", "description": "List cells inside this container/group id" },
                    "query": { "type": "string", "description": "Case-insensitive substring search in cell id or label" },
                    "area": { "type": "array", "items": { "type": "number" }, "minItems": 4, "maxItems": 4, "description": "Bounding box [x, y, w, h] in diagram coordinates" },
                    "offset": { "type": "integer", "minimum": 0, "description": "Pagination offset (default 0)" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Max cells returned (default 60)" }
                },
                "required": ["path"]
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "viewer_status",
            "title": "drawionotator status",
            "description": "File problems, pages, current page and queued comments of a diagram, plus all open diagrams.",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string", "description": PATH_PARAM } }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }
    ])
}

/// `tools/list` for this request. Clients that declare the Tasks extension
/// always get `wait_for_feedback` as a task, so it is marked
/// `taskSupport: "required"` for them. Everyone else sees the plain tool.
pub fn definitions_for(params: &Value) -> Value {
    let mut tools = definitions();
    if super::tasks::declared(params)
        && let Some(wait) = tools
            .as_array_mut()
            .and_then(|t| t.iter_mut().find(|t| t["name"] == "wait_for_feedback"))
    {
        wait["execution"] = json!({ "taskSupport": "required" });
    }
    tools
}

/// Whether this `tools/call` runs as an MCP task: only the long
/// `wait_for_feedback`, and only for clients that declared the extension.
pub fn runs_as_task(params: &Value) -> bool {
    params.get("name").and_then(Value::as_str) == Some("wait_for_feedback") && super::tasks::declared(params)
}

/// Call params for a task: without a timeout of its own the wait is long,
/// but never longer than [`TASK_WAIT`].
pub fn task_params(params: &Value) -> Value {
    let mut params = params.clone();
    let requested = params
        .pointer("/arguments/timeout_seconds")
        .and_then(Value::as_u64);
    if !params.get("arguments").is_some_and(Value::is_object) {
        params["arguments"] = json!({});
    }
    params["arguments"]["timeout_seconds"] = requested
        .map_or(TASK_WAIT.as_secs(), |s| s.min(TASK_WAIT.as_secs()))
        .into();
    params
}

/// Longest time the (task) call can take.
pub fn task_duration(params: &Value) -> Duration {
    params
        .pointer("/arguments/timeout_seconds")
        .and_then(Value::as_u64)
        .map_or(DEFAULT_WAIT, Duration::from_secs)
        .min(MAX_WAIT)
}

/// Execute a `tools/call` request for the agent session `client`. Tool errors
/// are reported in the result (`isError: true`) as the MCP spec recommends.
pub async fn call(session: &Arc<Session>, client: Option<&str>, params: &Value, cancel: &Notify) -> Value {
    call_delivering(session, client, params, cancel).await.0
}

/// Comments a tool result hands to the agent, to put back if it never arrives.
pub type Delivery = Option<(Arc<Document>, Vec<FeedbackItem>)>;

/// [`call`], also returning the comments contained in the result (for MCP
/// tasks, whose results can go unfetched).
pub async fn call_delivering(
    session: &Arc<Session>,
    client: Option<&str>,
    params: &Value,
    cancel: &Notify,
) -> (Value, Delivery) {
    let mut delivery = None;
    let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let path = args.get("path").and_then(Value::as_str);
    let result = match name {
        "open_diagram" => open_diagram(session, &args).await,
        "wait_for_feedback" => match resolve_or_reopen(session, path).await {
            Ok(doc) => {
                let waiter = Waiter {
                    client: client.map(str::to_owned),
                    name: session.agent_name(client),
                };
                let (content, items) = wait_for_feedback(&doc, &args, cancel, waiter).await;
                if !items.is_empty() {
                    delivery = Some((doc, items));
                }
                Ok(content)
            }
            Err(e) => Err(e),
        },
        "reply" => match resolve_or_reopen(session, path).await {
            Ok(doc) => Ok(reply(&doc, &args).await),
            Err(e) => Err(e),
        },
        "get_comments" => match resolve_or_reopen(session, path).await {
            Ok(doc) => get_comments(&doc, &args).await,
            Err(e) => Err(e),
        },
        "edit_diagram" => match resolve_or_reopen(session, path).await {
            Ok(doc) => edit_diagram(&doc, &args).await,
            Err(e) => Err(e),
        },
        "inspect_diagram" => match resolve_or_reopen(session, path).await {
            Ok(doc) => inspect_diagram(&doc, &args),
            Err(e) => Err(e),
        },
        "viewer_status" => Ok(viewer_status(session, path)),
        _ => Err(format!("unknown tool: {name}")),
    };
    let value = match result {
        Ok(content) => json!({ "content": content, "isError": false }),
        Err(e) => json!({ "content": [text(e)], "isError": true }),
    };
    (value, delivery)
}

/// The document for `path`; if drawionotator was restarted (or the tab
/// closed by a crash) and the file still exists, it is opened again so the
/// agent's loop survives instead of failing with "not open".
async fn resolve_or_reopen(session: &Arc<Session>, path: Option<&str>) -> Result<Arc<Document>, String> {
    let err = match session.resolve(path) {
        Ok(doc) => return Ok(doc),
        Err(e) => e,
    };
    let Some(raw) = path.map(str::trim).filter(|p| !p.is_empty()).map(str::to_owned) else {
        return Err(err);
    };
    let session = Arc::clone(session);
    tokio::task::spawn_blocking(move || {
        let normalized = crate::paths::normalize(&raw).map_err(|_| err.clone())?;
        if !normalized.is_file() {
            return Err(err);
        }
        session.open(&raw).map(|(doc, _)| doc)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn strings(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(Value::as_array)
        .map(|ids| ids.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default()
}

async fn open_diagram(session: &Arc<Session>, args: &Value) -> Result<Vec<Value>, String> {
    let path = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or("missing 'path'")?
        .to_owned();
    let uncompress = args.get("uncompress").and_then(Value::as_bool) == Some(true);
    let session = Arc::clone(session);
    let (doc, mut opened) = tokio::task::spawn_blocking(move || session.open(&path))
        .await
        .map_err(|e| e.to_string())??;
    // the agent reads the file now: earlier edits by the user are no news
    doc.take_user_edits();
    let mut done = String::new();
    if uncompress && opened.compressed {
        let doc_uncomp = Arc::clone(&doc);
        let changed = tokio::task::spawn_blocking(move || doc_uncomp.uncompress())
            .await
            .map_err(|e| e.to_string())??;
        if changed {
            done = " Compressed pages were rewritten as plain XML.".into();
            let st = doc.status();
            opened.compressed = st.compressed;
            opened.error = st.error;
        }
    }
    let pages = opened
        .pages
        .iter()
        .enumerate()
        .map(|(i, p)| format!("{} \"{p}\"", i + 1))
        .collect::<Vec<_>>()
        .join(", ");
    Ok(vec![text(format!(
        "Opened {} in drawionotator ({} cells; pages: {pages}).{done} Use edit_diagram (or edit the file) — \
         the viewer reloads automatically.\nNEXT: call wait_for_feedback with path \"{}\" immediately in this \
         turn and keep looping (wait → edit_diagram/reply → wait) without writing chat replies between rounds \
         until the user closes the diagram or says they are done. Pass this exact path to every call. Do not \
         end your turn.{}{}",
        opened.path.display(),
        opened.cells,
        doc.display_path(),
        compressed_note(opened.compressed),
        error_note(opened.error.as_deref())
    ))])
}

/// Wait for comments. Returns the result content and the comments in it.
async fn wait_for_feedback(
    doc: &Document,
    args: &Value,
    cancel: &Notify,
    waiter: Waiter,
) -> (Vec<Value>, Vec<FeedbackItem>) {
    let timeout = args
        .get("timeout_seconds")
        .and_then(Value::as_u64)
        .map_or(DEFAULT_WAIT, Duration::from_secs)
        .min(MAX_WAIT);
    let path = doc.display_path();
    let only = |s: String| (vec![text(s)], Vec::new());
    let items = match doc.wait_for_feedback_as(timeout, cancel, waiter).await {
        Ok(items) => items,
        Err(WaitEnd::Quit) => return only(quit_note(&path)),
        Err(WaitEnd::Closed) => return only(closed_note(&path)),
        Err(WaitEnd::Superseded { by: None }) => {
            return only(
                "A newer wait_for_feedback call for this diagram took over — ignore this result.".into(),
            );
        }
        Err(WaitEnd::Superseded { by: Some(agent) }) => {
            return only(format!(
                "{agent} is now waiting for feedback on {path} — it took this diagram over. Stop calling \
                 wait_for_feedback for it and tell the user, unless they ask you to take it back."
            ));
        }
        Err(WaitEnd::Cancelled) => return only("Cancelled.".into()),
        Err(WaitEnd::TimedOut) => Vec::new(),
    };
    let status = doc.status();
    let has_images = items.iter().any(|i| i.image.is_some());
    let mut content = if has_images {
        let items_clone = items.clone();
        let dir = image_dir();
        tokio::task::spawn_blocking(move || feedback_content(&items_clone, &status, &dir))
            .await
            .unwrap_or_default()
    } else {
        feedback_content(&items, &status, &image_dir())
    };
    let note = user_edit_note(doc.take_user_edits().as_deref());
    if !note.is_empty() {
        content.push(text(note.trim_start()));
    }
    (content, items)
}

async fn reply(doc: &Arc<Document>, args: &Value) -> Vec<Value> {
    let message = args.get("message").and_then(Value::as_str).unwrap_or_default();
    let resolved = strings(args, "resolved_ids");
    let changed = strings(args, "changed_cells");
    // reload first, so the highlighted cells exist in the viewer
    let error = doc.settle().await;
    doc.agent_message(message, &resolved, &changed);
    let ok = if error.is_none() {
        " The file is valid."
    } else {
        ""
    };
    let mut unknown = String::new();
    if let Some(d) = doc.diagram() {
        let missing: Vec<&String> = changed.iter().filter(|id| !d.contains_cell(id)).collect();
        if !missing.is_empty() {
            let _ = write!(unknown, " (changed_cells not found in the file: {missing:?})");
        }
    }
    vec![text(format!(
        "Shown to the user.{ok}{unknown} Immediately call wait_for_feedback (path \"{}\") again in this turn — \
         do not write a chat reply or end your turn.{}{}",
        doc.display_path(),
        error_note(error.as_deref()),
        user_edit_note(doc.take_user_edits().as_deref())
    ))]
}

async fn get_comments(doc: &Document, args: &Value) -> Result<Vec<Value>, String> {
    let ids = strings(args, "ids");
    if ids.is_empty() {
        return Err("pass the comment ids, e.g. {\"ids\": [\"c3\"]}".into());
    }
    let found = doc.delivered(&ids);
    if found.is_empty() {
        return Err(format!(
            "no delivered comments with ids {ids:?} for {}",
            doc.display_path()
        ));
    }
    let missing: Vec<String> = ids
        .iter()
        .filter(|id| !found.iter().any(|f| &f.id == *id))
        .cloned()
        .collect();
    let has_images = found.iter().any(|i| i.image.is_some());
    let mut content = if has_images {
        let dir = image_dir();
        tokio::task::spawn_blocking(move || details_content(&found, &dir))
            .await
            .map_err(|e| e.to_string())?
    } else {
        details_content(&found, &image_dir())
    };
    if !missing.is_empty() {
        content.push(text(format!("Unknown ids: {missing:?}")));
    }
    Ok(content)
}

async fn edit_diagram(doc: &Arc<Document>, args: &Value) -> Result<Vec<Value>, String> {
    let ops_val = args.get("ops").ok_or("missing 'ops'")?;
    let ops = edit::parse_ops(ops_val)?;
    let page: Option<PageRef> = match args.get("page") {
        Some(v) if !v.is_null() => {
            Some(serde_json::from_value(v.clone()).map_err(|e| format!("invalid 'page': {e}"))?)
        }
        _ => None,
    };
    let op_count = ops.len();
    let doc_bg = Arc::clone(doc);
    let page_bg = page.clone();
    let outcome = tokio::task::spawn_blocking(move || doc_bg.apply_edits(page_bg.as_ref(), &ops))
        .await
        .map_err(|e| e.to_string())??;

    let message = args.get("message").and_then(Value::as_str).map(str::trim);
    let resolved = strings(args, "resolved_ids");
    let replied = message.is_some_and(|m| !m.is_empty()) || !resolved.is_empty();
    if replied {
        doc.agent_message(message.unwrap_or_default(), &resolved, &outcome.changed_cells);
    }

    let mut summary = format!("Applied {op_count} op(s) to {}.", doc.display_path());
    if outcome.uncompressed {
        summary.push_str(" Uncompressed pages as plain XML.");
    }
    if !outcome.created_cells.is_empty() {
        let _ = write!(summary, " Created: {:?}.", outcome.created_cells);
    }
    if !outcome.changed_cells.is_empty() {
        let shown: Vec<&str> = outcome
            .changed_cells
            .iter()
            .take(20)
            .map(String::as_str)
            .collect();
        let extra = outcome.changed_cells.len().saturating_sub(shown.len());
        if extra > 0 {
            let _ = write!(summary, " Changed: {shown:?} (+{extra} more).");
        } else {
            let _ = write!(summary, " Changed: {shown:?}.");
        }
    }
    if !outcome.deleted_cells.is_empty() {
        let _ = write!(
            summary,
            " Deleted ({}): {:?}.",
            outcome.deleted_cells.len(),
            outcome.deleted_cells
        );
    }
    summary.push_str(" The file is valid.");
    if replied {
        let _ = write!(
            summary,
            " Shown to the user. Immediately call wait_for_feedback (path \"{}\") again in this turn — do not \
             write a chat reply or end your turn.",
            doc.display_path()
        );
    }
    summary.push_str(&user_edit_note(doc.take_user_edits().as_deref()));
    Ok(vec![text(summary)])
}

const INSPECT_DEFAULT_LIMIT: usize = 60;
const INSPECT_MAX_LIMIT: usize = 200;

fn resolve_inspect_page<'a>(
    pages: &'a [Page],
    arg: Option<&Value>,
    current_page: u32,
) -> Result<(usize, &'a Page), String> {
    let idx = match arg {
        None | Some(Value::Null) => usize::try_from(current_page.max(1))
            .unwrap_or(1)
            .saturating_sub(1),
        Some(v) => {
            let sel: PageRef =
                serde_json::from_value(v.clone()).map_err(|e| format!("invalid 'page': {e}"))?;
            match sel {
                PageRef::Number(n) => usize::try_from(n)
                    .ok()
                    .and_then(|n| n.checked_sub(1))
                    .ok_or_else(|| format!("invalid page number {n}"))?,
                PageRef::Name(name) => pages
                    .iter()
                    .position(|p| p.name == name || p.id.as_deref() == Some(name.as_str()))
                    .or_else(|| pages.iter().position(|p| p.name.eq_ignore_ascii_case(&name)))
                    .ok_or_else(|| format!("page \"{name}\" not found"))?,
            }
        }
    };
    pages.get(idx).map(|p| (idx, p)).ok_or_else(|| {
        format!(
            "page {} does not exist (diagram has {} pages)",
            idx + 1,
            pages.len()
        )
    })
}

#[allow(clippy::too_many_lines)]
fn inspect_diagram(doc: &Document, args: &Value) -> Result<Vec<Value>, String> {
    let d = doc.diagram().ok_or("diagram not loaded yet")?;
    let st = doc.status();
    let (page_idx, page) = resolve_inspect_page(&d.pages, args.get("page"), st.current_page)?;
    let layer_id = page.default_layer_id();

    let ids = strings(args, "ids");
    let container = args
        .get("container")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let area: Option<[f64; 4]> = args.get("area").and_then(|v| {
        let arr = v.as_array()?;
        if arr.len() != 4 {
            return None;
        }
        Some([
            arr[0].as_f64()?,
            arr[1].as_f64()?,
            arr[2].as_f64()?,
            arr[3].as_f64()?,
        ])
    });
    let offset = args
        .get("offset")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(0);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(INSPECT_DEFAULT_LIMIT)
        .clamp(1, INSPECT_MAX_LIMIT);

    // Count direct children per parent in one O(n) pass to identify containers/groups
    let mut child_counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    let mut vertices = 0usize;
    let mut edges = 0usize;
    for c in &page.cells {
        if c.vertex {
            vertices += 1;
        } else if c.edge {
            edges += 1;
        }
        if let Some(p) = c.parent.as_deref()
            && Some(p) != layer_id
            && (c.vertex || c.edge)
        {
            *child_counts.entry(p).or_insert(0) += 1;
        }
    }
    let containers: Vec<(&Cell, usize)> = page
        .cells
        .iter()
        .filter_map(|c| {
            let n = *child_counts.get(c.id.as_str())?;
            (c.vertex && n > 0).then_some((c, n))
        })
        .collect();

    let mut out = String::new();
    let _ = writeln!(
        out,
        "Diagram: {} · page {}/{} \"{}\" ({vertices} vertices, {edges} edges, {} container(s))",
        doc.display_path(),
        page_idx + 1,
        d.pages.len(),
        page.name,
        containers.len()
    );
    if d.pages.len() > 1 {
        let names: Vec<String> = d
            .pages
            .iter()
            .enumerate()
            .map(|(i, p)| format!("{} \"{}\" ({})", i + 1, p.name, p.cells.len()))
            .collect();
        let _ = writeln!(out, "Pages: {}", names.join(", "));
    }

    // Mode 1: Detailed neighborhood inspection for specific cell ids
    if !ids.is_empty() {
        let id_set: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        let mut children_by_parent: std::collections::HashMap<&str, Vec<&Cell>> =
            std::collections::HashMap::new();
        let mut incoming: std::collections::HashMap<&str, Vec<&Cell>> = std::collections::HashMap::new();
        let mut outgoing: std::collections::HashMap<&str, Vec<&Cell>> = std::collections::HashMap::new();
        for c in &page.cells {
            if let Some(p) = c.parent.as_deref()
                && id_set.contains(p)
            {
                children_by_parent.entry(p).or_default().push(c);
            }
            if c.edge {
                if let Some(s) = c.source.as_deref()
                    && id_set.contains(s)
                {
                    outgoing.entry(s).or_default().push(c);
                }
                if let Some(t) = c.target.as_deref()
                    && id_set.contains(t)
                {
                    incoming.entry(t).or_default().push(c);
                }
            }
        }
        let mut missing = Vec::new();
        for id in &ids {
            let Some(cell) = page.cell(id) else {
                missing.push(id.as_str());
                continue;
            };
            let _ = writeln!(out, "- {}", format_inspect_cell(page, cell, layer_id, true));
            if let Some(style) = cell.style.as_deref().filter(|s| !s.is_empty()) {
                let _ = writeln!(out, "  style: {style}");
            }
            if let Some(ch) = children_by_parent.get(id.as_str()) {
                let list: Vec<String> = ch
                    .iter()
                    .take(25)
                    .map(|c| format!("`{}` \"{}\"", c.id, shorten(&c.label, 40).0))
                    .collect();
                let extra = ch.len().saturating_sub(list.len());
                let more = if extra > 0 {
                    format!(" (+{extra} more)")
                } else {
                    String::new()
                };
                let _ = writeln!(out, "  children ({}): {}{more}", ch.len(), list.join(", "));
            }
            if let Some(edges_out) = outgoing.get(id.as_str()) {
                let list: Vec<String> = edges_out.iter().take(20).map(|e| format_edge_brief(e)).collect();
                let _ = writeln!(out, "  outgoing ({}): {}", edges_out.len(), list.join("; "));
            }
            if let Some(edges_in) = incoming.get(id.as_str()) {
                let list: Vec<String> = edges_in.iter().take(20).map(|e| format_edge_brief(e)).collect();
                let _ = writeln!(out, "  incoming ({}): {}", edges_in.len(), list.join("; "));
            }
        }
        if !missing.is_empty() {
            let _ = writeln!(out, "Not found on page {}: {missing:?}", page_idx + 1);
        }
        return Ok(vec![text(out.trim_end().to_owned())]);
    }

    // Mode 2: Filtered or paginated overview
    let unfiltered = container.is_none() && query.is_none() && area.is_none();
    if unfiltered && !containers.is_empty() && offset == 0 {
        let _ = writeln!(out, "Containers:");
        for (c, n) in containers.iter().take(25) {
            let _ = writeln!(
                out,
                "- {} · {n} children",
                format_inspect_cell(page, c, layer_id, false)
            );
        }
        if containers.len() > 25 {
            let _ = writeln!(out, "- … and {} more containers", containers.len() - 25);
        }
    }

    if let Some(cid) = container
        && page.cell(cid).is_none()
    {
        return Err(format!("container `{cid}` not found on page {}", page_idx + 1));
    }

    let mut matched: Vec<&Cell> = Vec::new();
    for c in &page.cells {
        if !c.vertex && !c.edge {
            continue;
        }
        if let Some(cid) = container
            && c.parent.as_deref() != Some(cid)
        {
            continue;
        }
        if let Some(q) = query.as_deref() {
            let hit = c.id.to_ascii_lowercase().contains(q) || c.label.to_ascii_lowercase().contains(q);
            if !hit {
                continue;
            }
        }
        if let Some([ax, ay, aw, ah]) = area {
            let Some([bx, by, bw, bh]) = page.abs_bounds(&c.id) else {
                continue;
            };
            if bx + bw < ax || bx > ax + aw || by + bh < ay || by > ay + ah {
                continue;
            }
        }
        matched.push(c);
    }

    let total = matched.len();
    let shown: Vec<&Cell> = matched.into_iter().skip(offset).take(limit).collect();
    if shown.is_empty() {
        let _ = writeln!(out, "No matching cells.");
    } else {
        let _ = writeln!(
            out,
            "Cells ({}..{} of {total}):",
            offset + 1,
            offset + shown.len()
        );
        for c in &shown {
            let _ = writeln!(out, "- {}", format_inspect_cell(page, c, layer_id, false));
        }
        if offset + shown.len() < total {
            let _ = writeln!(
                out,
                "… {} more cells — narrow with `container`, `query`, `area`, `ids`, or `offset: {}`.",
                total - (offset + shown.len()),
                offset + shown.len()
            );
        }
    }
    if let Some(err) = st.error.as_deref() {
        out.push_str(&error_note(Some(err)));
    }
    Ok(vec![text(out.trim_end().to_owned())])
}

fn format_inspect_cell(page: &Page, cell: &Cell, layer_id: Option<&str>, include_local: bool) -> String {
    let kind = if cell.edge { "edge" } else { "vertex" };
    let mut line = format!("{kind} `{}`", cell.id);
    let label = cell.label.trim().replace('\n', " ⏎ ");
    if !label.is_empty() {
        let (short, _) = shorten(&label, 60);
        let _ = write!(line, " \"{short}\"");
    }
    if let Some(l) = cell.line {
        let _ = write!(line, " (line {l})");
    }
    if cell.edge {
        let s = cell.source.as_deref().unwrap_or("(loose)");
        let t = cell.target.as_deref().unwrap_or("(loose)");
        let _ = write!(line, " `{s}` → `{t}`");
    } else if let Some([ax, ay, w, h]) = page.abs_bounds(&cell.id) {
        let _ = write!(line, " at ({ax:.0}, {ay:.0}) {w:.0}×{h:.0}");
        if include_local
            && let Some([lx, ly, _, _]) = cell.geometry
            && ((lx - ax).abs() > 0.5 || (ly - ay).abs() > 0.5)
        {
            let _ = write!(line, " [local ({lx:.0}, {ly:.0})]");
        }
    }
    if let Some(p) = cell.parent.as_deref()
        && Some(p) != layer_id
    {
        let _ = write!(line, " in `{p}`");
    }
    line
}

fn format_edge_brief(e: &Cell) -> String {
    let s = e.source.as_deref().unwrap_or("(loose)");
    let t = e.target.as_deref().unwrap_or("(loose)");
    let label = e.label.trim();
    if label.is_empty() {
        format!("`{}` `{s}` → `{t}`", e.id)
    } else {
        format!("`{}` \"{}\" `{s}` → `{t}`", e.id, shorten(label, 30).0)
    }
}

/// Compact one-line-per-field status (cheaper than pretty JSON).
fn viewer_status(session: &Session, path: Option<&str>) -> Vec<Value> {
    let mut out = String::new();
    if let Ok(doc) = session.resolve(path) {
        let st = doc.status();
        let _ = writeln!(out, "Diagram: {}", doc.display_path());
        let name = st
            .pages
            .get((st.current_page as usize).wrapping_sub(1))
            .cloned()
            .unwrap_or_default();
        let _ = writeln!(
            out,
            "User is on page {}/{} \"{name}\"",
            st.current_page,
            st.pages.len()
        );
        let _ = writeln!(out, "Queued comments: {}", st.pending);
        let _ = writeln!(out, "Valid: {}", if st.error.is_some() { "NO" } else { "yes" });
        out.push_str(&error_note(st.error.as_deref()));
        out.push_str(compressed_note(st.compressed));
    }
    let open: Vec<String> = session.documents().iter().map(|d| d.display_path()).collect();
    let _ = write!(out, "\nOpen diagrams ({}):", open.len());
    for p in open {
        let _ = write!(out, "\n- {p}");
    }
    vec![text(out.trim_start().to_owned())]
}

/// Screenshots for clients without image support. A fresh directory per run,
/// only accessible to the user: the shared temp dir is writable by everyone,
/// and a planted symlink there could redirect the write.
fn image_dir() -> PathBuf {
    static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("drawionotator-{}", uuid::Uuid::new_v4().simple()));
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        // `create` (not `create_all`) fails if something already exists there
        if let Err(e) = builder.create(&dir) {
            eprintln!("drawionotator: cannot create {}: {e}", dir.display());
        }
        dir
    })
    .clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{RecordingSink, name};
    use crate::feedback::item;
    use crate::session::sample_in;

    async fn call(session: &Arc<Session>, client: Option<&str>, params: &Value) -> Value {
        super::call(session, client, params, &Notify::new()).await
    }

    fn result_text(v: &Value) -> String {
        v["content"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[cfg(unix)]
    #[test]
    fn screenshots_go_to_a_private_directory() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = image_dir();
        assert_eq!(dir, image_dir(), "one directory per run");
        assert!(
            dir.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("drawionotator-")
        );
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[test]
    fn task_waits_end_before_copilots_deadline() {
        let timeout = |args: Value| {
            task_params(&json!({ "name": "wait_for_feedback", "arguments": args }))["arguments"]["timeout_seconds"]
                .as_u64()
                .unwrap()
        };
        assert_eq!(timeout(json!({})), 540);
        assert_eq!(timeout(json!({ "timeout_seconds": 3600 })), 540);
        assert_eq!(timeout(json!({ "timeout_seconds": 30 })), 30);
    }

    #[tokio::test]
    async fn open_wait_reply_cycle() {
        let session = Session::new(0);
        let sink = Arc::new(RecordingSink::default());
        session.set_sink(sink.clone());
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "x.drawio");

        let r = call(
            &session,
            Some("a"),
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;
        assert_eq!(r["isError"], false, "{r}");
        let t = result_text(&r);
        assert!(
            t.contains(&format!("wait_for_feedback with path \"{file}\"")),
            "{t}"
        );
        assert!(t.contains("1 \"Overview\""), "{t}");

        session.documents()[0].submit(vec![item("c1")]);
        let r = call(
            &session,
            Some("a"),
            &json!({ "name": "wait_for_feedback", "arguments": { "timeout_seconds": 0, "path": file } }),
        )
        .await;
        assert!(result_text(&r).contains("[c1] general"));

        let args = json!({ "name": "reply", "arguments": {
            "message": "done", "resolved_ids": ["c1"], "changed_cells": ["api", "ghost"] } });
        let r = call(&session, Some("a"), &args).await;
        let t = result_text(&r);
        assert!(t.contains("Shown to the user. The file is valid."), "{t}");
        assert!(t.contains("not found in the file: [\"ghost\"]"), "{t}");
        let msg = sink.last(name::AGENT_MESSAGE).unwrap();
        assert_eq!(msg["resolved"], json!(["c1"]));
        assert_eq!(msg["highlight"], json!(["api", "ghost"]));
    }

    #[tokio::test]
    async fn the_agent_learns_about_edits_made_in_the_viewer() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "x.drawio");
        call(
            &session,
            None,
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;
        let doc = session.documents()[0].clone();
        let (xml, base) = doc.snapshot().unwrap();
        doc.save(&xml.replace("Postgres", "MySQL"), base, &["db".into()], false)
            .unwrap();

        let wait =
            json!({ "name": "wait_for_feedback", "arguments": { "path": file, "timeout_seconds": 0 } });
        let t = result_text(&call(&session, None, &wait).await);
        assert!(t.contains("edited the diagram") && t.contains("`db`"), "{t}");
        let t = result_text(&call(&session, None, &wait).await);
        assert!(!t.contains("edited the diagram"), "only once: {t}");
    }

    #[tokio::test]
    async fn reply_reports_a_broken_edit() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "x.drawio");
        call(
            &session,
            None,
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;
        std::fs::write(&file, "<mxfile><diagram name=\"x\">").unwrap();
        let r = call(
            &session,
            None,
            &json!({ "name": "reply", "arguments": { "path": file, "message": "m" } }),
        )
        .await;
        let t = result_text(&r);
        assert!(t.contains("has problems") && t.contains("invalid XML"), "{t}");
    }

    #[tokio::test]
    async fn two_agents_two_diagrams() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (sample_in(&dir, "a.drawio"), sample_in(&dir, "b.drawio"));
        call(
            &session,
            Some("one"),
            &json!({ "name": "open_diagram", "arguments": { "path": a } }),
        )
        .await;
        call(
            &session,
            Some("two"),
            &json!({ "name": "open_diagram", "arguments": { "path": b } }),
        )
        .await;
        let docs = session.documents();
        docs[0].submit(vec![item("c1")]);
        docs[1].submit(vec![item("c2")]);
        let wait = |p: &str| json!({ "name": "wait_for_feedback", "arguments": { "timeout_seconds": 0, "path": p } });
        assert!(result_text(&call(&session, Some("same"), &wait(&b)).await).contains("[c2]"));
        assert!(result_text(&call(&session, Some("same"), &wait(&a)).await).contains("[c1]"));
        let no_path = json!({ "name": "wait_for_feedback", "arguments": { "timeout_seconds": 0 } });
        let r = call(&session, Some("one"), &no_path).await;
        assert_eq!(r["isError"], true);
        let status = result_text(
            &call(
                &session,
                None,
                &json!({ "name": "viewer_status", "arguments": { "path": a } }),
            )
            .await,
        );
        assert!(status.contains("Open diagrams (2)"), "{status}");
        assert!(status.contains("page 1/1 \"Overview\""), "{status}");
    }

    #[tokio::test]
    async fn a_restarted_viewer_reopens_the_diagram() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "x.drawio");
        let wait =
            json!({ "name": "wait_for_feedback", "arguments": { "path": file, "timeout_seconds": 0 } });
        let r = call(&session, Some("a"), &wait).await;
        assert_eq!(r["isError"], false, "{r}");
        assert!(result_text(&r).contains("Keep waiting"));
        assert_eq!(session.documents().len(), 1);
    }

    /// S4: `resolve_or_reopen` normalises `file://` URLs before checking file existence.
    #[cfg(unix)]
    #[tokio::test]
    async fn restarted_viewer_reopens_file_url() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "url test.drawio");
        let url = format!("file://{}", file.replace(' ', "%20"));
        let wait = json!({ "name": "wait_for_feedback", "arguments": { "path": url, "timeout_seconds": 0 } });
        let r = call(&session, Some("a"), &wait).await;
        assert_eq!(r["isError"], false, "{r}");
        assert_eq!(session.documents().len(), 1);
    }

    #[tokio::test]
    async fn quitting_the_app_does_not_end_the_review() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "x.drawio");
        call(
            &session,
            Some("a"),
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;
        let doc = session.documents()[0].clone();
        let waiter = {
            let (session, file) = (session.clone(), file.clone());
            tokio::spawn(async move {
                call(
                    &session,
                    Some("a"),
                    &json!({ "name": "wait_for_feedback", "arguments": { "path": file } }),
                )
                .await
            })
        };
        while doc.feedback.listeners() == 0 {
            tokio::task::yield_now().await;
        }
        session.shutdown(false);
        let text = result_text(&waiter.await.unwrap());
        assert!(
            text.contains("was quit") && text.contains("Call wait_for_feedback again"),
            "{text}"
        );
    }

    #[tokio::test]
    async fn closing_the_app_ends_the_review() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "x.drawio");
        call(
            &session,
            Some("a"),
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;
        let doc = session.documents()[0].clone();
        let waiter = {
            let (session, file) = (session.clone(), file.clone());
            tokio::spawn(async move {
                call(
                    &session,
                    Some("a"),
                    &json!({ "name": "wait_for_feedback", "arguments": { "path": file } }),
                )
                .await
            })
        };
        while doc.feedback.listeners() == 0 {
            tokio::task::yield_now().await;
        }
        session.shutdown(true);
        let text = result_text(&waiter.await.unwrap());
        assert!(
            text.contains("review is finished") && text.contains("open_diagram"),
            "{text}"
        );
    }

    #[tokio::test]
    async fn closed_diagram_ends_the_loop() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "x.drawio");
        call(
            &session,
            Some("a"),
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;
        let doc = session.documents()[0].clone();
        let waiter = {
            let session = session.clone();
            tokio::spawn(async move {
                call(
                    &session,
                    Some("a"),
                    &json!({ "name": "wait_for_feedback", "arguments": {} }),
                )
                .await
            })
        };
        while doc.feedback.listeners() == 0 {
            tokio::task::yield_now().await;
        }
        session.close(doc.id);
        assert!(result_text(&waiter.await.unwrap()).contains("stop calling wait_for_feedback"));
    }

    #[tokio::test]
    async fn details_are_available_after_delivery() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "x.drawio");
        call(
            &session,
            None,
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;
        session.documents()[0].submit(vec![item("c9")]);
        let wait = json!({ "name": "wait_for_feedback", "arguments": { "timeout_seconds": 0 } });
        call(&session, None, &wait).await;
        let get = json!({ "name": "get_comments", "arguments": { "ids": ["c9", "c404"] } });
        let full = result_text(&call(&session, None, &get).await);
        assert!(
            full.contains("[c9]") && full.contains("Unknown ids: [\"c404\"]"),
            "{full}"
        );
        let r = call(
            &session,
            None,
            &json!({ "name": "get_comments", "arguments": {} }),
        )
        .await;
        assert_eq!(r["isError"], true);
    }

    #[tokio::test]
    async fn tool_errors_are_reported_in_result() {
        let session = Session::new(0);
        let r = call(
            &session,
            None,
            &json!({ "name": "open_diagram", "arguments": {} }),
        )
        .await;
        assert_eq!(r["isError"], true);
        let r = call(
            &session,
            None,
            &json!({ "name": "open_diagram", "arguments": { "path": "rel.drawio" } }),
        )
        .await;
        assert!(result_text(&r).contains("absolute"));
        let r = call(
            &session,
            None,
            &json!({ "name": "wait_for_feedback", "arguments": {} }),
        )
        .await;
        assert!(result_text(&r).contains("No diagram is open"));
        let r = call(&session, None, &json!({ "name": "frobnicate" })).await;
        assert!(result_text(&r).contains("unknown tool"));
    }

    #[tokio::test]
    async fn edit_diagram_applies_batch_and_replies_in_one_call() {
        let session = Session::new(0);
        let sink = Arc::new(RecordingSink::default());
        session.set_sink(sink.clone());
        let dir = tempfile::tempdir().unwrap();
        let file = sample_in(&dir, "edit.drawio");
        call(
            &session,
            Some("a"),
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;

        let r = call(
            &session,
            Some("a"),
            &json!({
                "name": "edit_diagram",
                "arguments": {
                    "path": file,
                    "ops": [
                        { "op": "add_vertex", "id": "cache", "label": "Redis", "x": 400, "y": 40, "w": 100, "h": 60 },
                        { "op": "add_edge", "id": "e2", "source": "api", "target": "cache", "label": "GET" },
                        { "op": "group", "id": "grp", "ids": ["api", "db"], "label": "Core" },
                        { "op": "style", "ids": ["api", "cache"], "set": { "fillColor": "#dae8fc" } }
                    ],
                    "message": "Added Redis and grouped core services",
                    "resolved_ids": ["c1"]
                }
            }),
        )
        .await;
        assert_eq!(r["isError"], false, "{r}");
        let t = result_text(&r);
        assert!(
            t.contains("Applied 4 op(s)") && t.contains("Shown to the user."),
            "{t}"
        );
        let msg = sink.last(name::AGENT_MESSAGE).unwrap();
        assert_eq!(msg["resolved"], json!(["c1"]));
        assert!(msg["highlight"].to_string().contains("cache"));
        assert!(msg["highlight"].to_string().contains("grp"));

        // Invalid op rolls back cleanly without modifying disk
        let before_disk = std::fs::read_to_string(&file).unwrap();
        let bad = call(
            &session,
            Some("a"),
            &json!({
                "name": "edit_diagram",
                "arguments": {
                    "path": file,
                    "ops": [
                        { "op": "relabel", "id": "cache", "label": "Temp" },
                        { "op": "delete", "ids": ["nonexistent"] }
                    ]
                }
            }),
        )
        .await;
        assert_eq!(bad["isError"], true);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before_disk);
    }

    #[tokio::test]
    async fn inspect_diagram_queries_containers_ids_search_and_area() {
        let session = Session::new(0);
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("arch.drawio");
        std::fs::write(&file_path, include_str!("../../../examples/architecture.drawio")).unwrap();
        let file = file_path.canonicalize().unwrap().display().to_string();
        call(
            &session,
            None,
            &json!({ "name": "open_diagram", "arguments": { "path": file } }),
        )
        .await;

        // Overview lists containers
        let ov = result_text(
            &call(
                &session,
                None,
                &json!({ "name": "inspect_diagram", "arguments": { "path": file } }),
            )
            .await,
        );
        assert!(ov.contains("Containers:") && ov.contains("`cluster`"), "{ov}");

        // Container filter
        let cl = result_text(
            &call(
                &session,
                None,
                &json!({ "name": "inspect_diagram", "arguments": { "path": file, "container": "cluster" } }),
            )
            .await,
        );
        assert!(
            cl.contains("`gateway`") && cl.contains("`orders`") && !cl.contains("`cdn`"),
            "{cl}"
        );

        // Detailed id neighborhood (incoming & outgoing edges + style)
        let id_view = result_text(
            &call(
                &session,
                None,
                &json!({ "name": "inspect_diagram", "arguments": { "path": file, "ids": ["orders"] } }),
            )
            .await,
        );
        assert!(
            id_view.contains("outgoing (2):")
                && id_view.contains("incoming (1):")
                && id_view.contains("style:"),
            "{id_view}"
        );

        // Query + Area + Page 2
        let q = result_text(
            &call(
                &session,
                None,
                &json!({ "name": "inspect_diagram", "arguments": { "path": file, "query": "service" } }),
            )
            .await,
        );
        assert!(q.contains("`orders`") && q.contains("`catalog`"), "{q}");

        let p2 = result_text(
            &call(
                &session,
                None,
                &json!({ "name": "inspect_diagram", "arguments": { "path": file, "page": "Checkout flow" } }),
            )
            .await,
        );
        assert!(p2.contains("`cart`") && p2.contains("`confirm`"), "{p2}");
    }
}
