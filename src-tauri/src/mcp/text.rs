//! Texts shown to the agent: server instructions, the review prompt and the
//! rendering of user feedback into MCP content blocks.

use std::fmt::Write as _;
use std::path::Path;

use base64::Engine as _;
use serde_json::{Value, json};

use super::{RpcResult, code};
use crate::document::DocStatus;
use crate::feedback::{Action, CellRef, FeedbackItem, FeedbackKind, ShapeKind, SketchShape};

pub const INSTRUCTIONS: &str = "\
drawionotator is a draw.io diagram viewer next to you for pair-designing diagrams with the user. \
When they say \"open in drawionotator\" (\"öffne in drawionotator\"), call `open_diagram` with the .drawio file, \
then loop: `wait_for_feedback` → edit the diagram → `reply` (or pass `message`/`resolved_ids` directly to \
`edit_diagram` to save a roundtrip) → `wait_for_feedback` again, until the user says they are done. \
Prefer `edit_diagram` for incremental edits, styling, moving, grouping/combining shapes and cascading deletes \
(faster, XML-safe, validates atomically); use `inspect_diagram` to query large or complex diagrams without \
reading raw XML; direct XML editing remains available for full rewrites. Comments name the cells by id and \
line in the file. Sketches are drawn by the user in red over the diagram (freehand, arrows, rectangles, notes) \
and come with the cells they touch. The user can also edit the diagram in drawionotator themselves: when a \
result says so, re-inspect or re-read before your next edit. Feedback is compact by default; call \
`get_comments` only when you need full styles or full-resolution screenshots.";

/// Result of a wait that ended because drawionotator quit.
pub fn quit_note(path: &str) -> String {
    format!(
        "drawionotator was quit (e.g. for an update). Call wait_for_feedback again immediately with path \
         \"{path}\" in this turn — that restarts drawionotator and reopens the diagram. Do not write a chat \
         reply or end your turn unless the user said they are done."
    )
}

/// Result of a wait that ended because the user closed the diagram or drawionotator.
pub fn closed_note(path: &str) -> String {
    format!(
        "The user closed {path} in drawionotator. The review is finished — stop calling wait_for_feedback. If \
         the user asks to continue later, call open_diagram again."
    )
}

const REVIEW_PROMPT: &str = "\
Open {FILE} in drawionotator (call `open_diagram` with its absolute path) and pair-design it with me: loop \
`wait_for_feedback` → edit the .drawio XML → `reply` (summary + resolved_ids + changed cell ids) → \
`wait_for_feedback` until I say we are done. drawionotator reloads automatically.";

pub fn review_prompt_definition() -> Value {
    json!({
        "name": "review",
        "title": "Pair-design in drawionotator",
        "description": "Open a draw.io diagram in drawionotator and loop on the user's feedback",
        "arguments": [{
            "name": "file",
            "description": "Diagram (.drawio); default: the one you are working on",
            "required": false
        }]
    })
}

pub fn review_prompt(params: &Value) -> RpcResult {
    if params.get("name").and_then(Value::as_str) != Some("review") {
        return Err((code::INVALID_PARAMS, "unknown prompt".into()));
    }
    let file = params
        .pointer("/arguments/file")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|f| !f.is_empty())
        .map_or_else(
            || "the draw.io diagram we are working on".to_owned(),
            |f| format!("`{f}`"),
        );
    Ok(json!({
        "description": "Pair-design in drawionotator",
        "messages": [{ "role": "user", "content": { "type": "text", "text": REVIEW_PROMPT.replace("{FILE}", &file) } }]
    }))
}

pub fn text(s: impl Into<String>) -> Value {
    json!({ "type": "text", "text": s.into() })
}

/// Default limits keep tool results small; `get_comments` returns everything.
const LABEL_LIMIT: usize = 120;
const STYLE_LIMIT: usize = 100;
const AREA_CELLS_LIMIT: usize = 12;
const ERROR_LIMIT: usize = 1500;

/// Shorten `s` to about `limit` characters (at a word boundary). Returns the
/// text and whether it was cut.
pub fn shorten(s: &str, limit: usize) -> (String, bool) {
    if s.chars().count() <= limit {
        return (s.to_owned(), false);
    }
    let cut: String = s.chars().take(limit).collect();
    // break after the last space or `;` in the second half (as a char position:
    // `&nbsp;` and other spaces are several bytes long)
    let cut = cut
        .char_indices()
        .enumerate()
        .filter(|&(n, (_, c))| n > limit / 2 && (c.is_whitespace() || c == ';'))
        .last()
        .map_or(cut.as_str(), |(_, (i, c))| &cut[..i + c.len_utf8()]);
    let rest = s.chars().count() - cut.chars().count();
    (format!("{} … [+{rest} chars]", cut.trim_end()), true)
}

/// Warning appended to tool results while the file is broken.
pub fn error_note(error: Option<&str>) -> String {
    error.map_or_else(String::new, |e| {
        let (e, _) = shorten(e, ERROR_LIMIT);
        format!("\n\n⚠️ The diagram file has problems — fix them first:\n```\n{e}\n```")
    })
}

/// How many edited cell ids to list.
const EDITS_LIMIT: usize = 15;

/// Note appended when the user edited the diagram in the viewer.
pub fn user_edit_note(edited: Option<&[String]>) -> String {
    let Some(ids) = edited else {
        return String::new();
    };
    let mut cells: Vec<String> = ids.iter().take(EDITS_LIMIT).map(|id| format!("`{id}`")).collect();
    if ids.len() > EDITS_LIMIT {
        cells.push(format!("… +{}", ids.len() - EDITS_LIMIT));
    }
    let which = if cells.is_empty() {
        String::new()
    } else {
        format!(" (cells {})", cells.join(", "))
    };
    format!(
        "\n\n✏️ The user edited the diagram in drawionotator themselves{which}. Re-read the file before your \
         next edit and keep their changes — never write it back from memory."
    )
}

/// Hint appended while pages are stored compressed.
pub fn compressed_note(compressed: bool) -> &'static str {
    if compressed {
        "\n\nNote: some pages are stored compressed (base64 inside <diagram>), so they cannot be edited as \
         XML. Call open_diagram again with \"uncompress\": true to rewrite the file as plain XML (the diagram \
         stays the same)."
    } else {
        ""
    }
}

/// How much of a comment to render.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Detail {
    /// Default for `wait_for_feedback`: shortened texts, small preview image.
    Compact,
    /// For `get_comments`: everything, full-resolution image.
    Full,
}

/// Render user feedback for `wait_for_feedback` (compact).
pub fn feedback_content(items: &[FeedbackItem], status: &DocStatus, image_dir: &Path) -> Vec<Value> {
    let note = error_note(status.error.as_deref());
    let doc = status.path.as_deref().unwrap_or("the diagram");
    let page = page_label(
        status.current_page,
        status.pages.get((status.current_page as usize).wrapping_sub(1)),
    );
    if items.is_empty() {
        return vec![text(format!(
            "No feedback yet (user is on {page}). Keep waiting: call wait_for_feedback again immediately with \
             path \"{doc}\" in this turn — do not write a chat reply or end your turn until the user closes \
             the diagram or says they are done.{note}"
        ))];
    }
    let mut out = vec![text(format!(
        "{} comment(s) on {doc} (user is on {page}):",
        items.len()
    ))];
    let mut shortened = false;
    for item in items {
        let (blocks, cut) = render_item(item, Detail::Compact, image_dir);
        shortened |= cut;
        out.extend(blocks);
    }
    let more = if shortened {
        " Some details were shortened — call get_comments(ids) if you need them in full."
    } else {
        ""
    };
    out.push(text(format!(
        "Next: apply the edits with `edit_diagram` (pass `message` + `resolved_ids` to reply in the same call) \
         or edit the .drawio XML and call `reply`, then immediately call `wait_for_feedback` again in this turn \
         without writing a chat reply or ending your turn.{more}{note}"
    )));
    out
}

/// Render comments with all details (for `get_comments`).
pub fn details_content(items: &[FeedbackItem], image_dir: &Path) -> Vec<Value> {
    items
        .iter()
        .flat_map(|item| render_item(item, Detail::Full, image_dir).0)
        .collect()
}

fn page_label(page: u32, name: Option<&String>) -> String {
    match name {
        Some(name) => format!("page {page} \"{name}\""),
        None => format!("page {page}"),
    }
}

/// Content blocks for one comment and whether something was left out.
fn render_item(item: &FeedbackItem, detail: Detail, image_dir: &Path) -> (Vec<Value>, bool) {
    let full = detail == Detail::Full;
    let mut cut = false;
    let mut s = String::new();
    let page = page_label(item.page, item.page_name.as_ref());
    let _ = match item.kind {
        FeedbackKind::Cells => writeln!(s, "## [{}] {page} · {} cell(s)", item.id, item.cells.len()),
        FeedbackKind::Area if !item.shapes.is_empty() => writeln!(s, "## [{}] {page} · sketch", item.id),
        FeedbackKind::Area => writeln!(s, "## [{}] {page} · area", item.id),
        FeedbackKind::General => writeln!(s, "## [{}] general", item.id),
    };
    if let Some([x, y, w, h]) = item.rect {
        let _ = writeln!(
            s,
            "Area: x={x:.0} y={y:.0} w={w:.0} h={h:.0} (diagram coordinates)"
        );
    }
    let limit = if full || item.kind == FeedbackKind::Cells {
        usize::MAX
    } else {
        AREA_CELLS_LIMIT
    };
    if !item.shapes.is_empty() {
        let _ = writeln!(
            s,
            "Sketch (drawn in red on the screenshot by the user; notes are typed; diagram coordinates):"
        );
        for shape in &item.shapes {
            let _ = writeln!(s, "- {}", describe_shape(shape));
        }
    }
    if !item.cells.is_empty() && item.kind == FeedbackKind::Area {
        let what = if item.shapes.is_empty() {
            "Cells in the area:"
        } else {
            "Cells the sketch points at:"
        };
        let _ = writeln!(s, "{what}");
    }
    for cell in item.cells.iter().take(limit) {
        let (line, c) = describe_cell(cell, full);
        cut |= c;
        let _ = writeln!(s, "- {line}");
    }
    if item.cells.len() > limit {
        let _ = writeln!(s, "- … and {} more", item.cells.len() - limit);
        cut = true;
    }
    match item.action {
        Action::Delete => {
            let _ = writeln!(s, "Action: DELETE these cells (and edges attached only to them).");
        }
        Action::Relabel => {
            let new = item.replacement.as_deref().unwrap_or_default();
            let _ = writeln!(s, "Action: change the label to \"{new}\".");
        }
        Action::Comment => {}
    }
    if !item.comment.is_empty() {
        let _ = writeln!(s, "{}", item.comment);
    } else if item.action == Action::Comment {
        let _ = writeln!(s, "(no comment)");
    }

    let mut blocks = Vec::new();
    if let Some(full_png) = item.image.as_deref() {
        // keep the full-resolution screenshot on disk for clients without image support;
        // `Detail::Full` (`get_comments`) reuses the file already written on delivery
        let overwrite = !full;
        if let Some(file) = save_png(full_png, &item.id, image_dir, overwrite) {
            let _ = writeln!(s, "Screenshot file: {}", file.display());
        }
        let clean = item.clean.as_deref();
        if let Some(file) =
            clean.and_then(|png| save_png(png, &format!("{}-clean", item.id), image_dir, overwrite))
        {
            let _ = writeln!(s, "Without the sketch: {}", file.display());
        }
        let shown = if full {
            full_png
        } else {
            item.preview.as_deref().unwrap_or(full_png)
        };
        cut |= !full && item.preview.is_some();
        blocks.push(text(s));
        blocks.push(json!({ "type": "image", "data": shown, "mimeType": "image/png" }));
        if let Some(clean) = clean.filter(|_| full) {
            blocks.push(json!({ "type": "image", "data": clean, "mimeType": "image/png" }));
        }
    } else {
        blocks.push(text(s));
    }
    (blocks, cut)
}

/// One line per sketch shape, e.g. ``arrow from (120, 40) `api` "API" to (300, 40) `db` "DB"``.
fn describe_shape(shape: &SketchShape) -> String {
    let at = |[x, y]: [f64; 2]| format!("({x:.0}, {y:.0})");
    let cell = |c: Option<&String>| c.map_or_else(|| " (empty canvas)".to_owned(), |c| format!(" {c}"));
    let cells = |what: &str, none: &str| {
        if shape.cells.is_empty() {
            none.to_owned()
        } else {
            format!("{what} {}", shape.cells.join(", "))
        }
    };
    let [x, y, w, h] = shape.bounds;
    let size = format!("{w:.0}×{h:.0} at {}", at([x, y]));
    match shape.kind {
        ShapeKind::Arrow => format!(
            "arrow from {}{} to {}{}",
            at(shape.from.unwrap_or([x, y])),
            cell(shape.from_cell.as_ref()),
            at(shape.to.unwrap_or([x + w, y + h])),
            cell(shape.to_cell.as_ref()),
        ),
        ShapeKind::Rect => format!("rectangle {size}, {}", cells("around", "around empty canvas")),
        ShapeKind::Text => format!(
            "note \"{}\" at {}",
            shape.label.as_deref().unwrap_or_default().trim(),
            at([x, y])
        ),
        ShapeKind::Pen if shape.closed => format!("loop {size}, {}", cells("around", "around empty canvas")),
        ShapeKind::Pen => format!("freehand stroke {size}, {}", cells("over", "over empty canvas")),
    }
}

/// One line per cell, e.g. ``vertex `api` "API Gateway" (line 7) at (40, 40) 120×60 · style: rounded=1;``.
/// Children of a group listed in compact feedback.
const CHILDREN_LIMIT: usize = 8;

fn describe_cell(cell: &CellRef, full: bool) -> (String, bool) {
    let mut cut = false;
    let mut short = |t: &str, limit: usize| {
        if full {
            t.to_owned()
        } else {
            let (t, c) = shorten(t, limit);
            cut |= c;
            t
        }
    };
    let kind = if cell.kind.is_empty() { "cell" } else { &cell.kind };
    let mut line = format!("{kind} `{}`", cell.id);
    let label = cell.label.trim().replace('\n', " ⏎ ");
    if label.is_empty() {
        line.push_str(" (no label)");
    } else {
        let _ = write!(line, " \"{}\"", short(&label, LABEL_LIMIT));
    }
    if let Some(l) = cell.line {
        let _ = write!(line, " (line {l})");
    }
    if cell.kind == "edge" {
        let end = |e: &Option<String>| e.clone().unwrap_or_else(|| "(loose end)".into());
        let _ = write!(line, " from {} to {}", end(&cell.source), end(&cell.target));
    } else if let Some([x, y, w, h]) = cell.bounds {
        let _ = write!(line, " at ({x:.0}, {y:.0}) {w:.0}×{h:.0}");
    }
    if let Some(c) = &cell.container {
        let _ = write!(line, " in {c}");
    }
    let mut more = false;
    if !cell.children.is_empty() {
        let shown = if full { cell.children.len() } else { CHILDREN_LIMIT };
        let _ = write!(
            line,
            " · contains {}",
            cell.children
                .iter()
                .take(shown)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        );
        if cell.children.len() > shown {
            let _ = write!(line, " +{} more", cell.children.len() - shown);
            more = true;
        }
    }
    if let Some(style) = cell.style.as_deref().filter(|s| !s.is_empty()) {
        let _ = write!(line, " · style: {}", short(style, STYLE_LIMIT));
    }
    (line, cut || more)
}

fn save_png(b64: &str, id: &str, dir: &Path, overwrite: bool) -> Option<std::path::PathBuf> {
    let file = dir.join(format!("{}.png", sanitize(id)));
    if !overwrite && file.is_file() {
        return Some(file);
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    if !dir.is_dir() {
        std::fs::create_dir_all(dir).ok()?;
    }
    std::fs::write(&file, bytes).ok()?;
    Some(file)
}

/// Ids come from the UI; never let them escape the image directory.
fn sanitize(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feedback::item;

    fn status() -> DocStatus {
        DocStatus {
            id: 1,
            path: Some("/x/a.drawio".into()),
            error: None,
            version: 1,
            listeners: 1,
            agents: Vec::new(),
            pending: 0,
            current_page: 1,
            pages: vec!["Overview".into()],
            compressed: false,
        }
    }

    fn all_text(blocks: &[Value]) -> String {
        blocks
            .iter()
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn renders_cell_comments_with_ids_lines_and_actions() {
        let mut c = item("c1");
        c.kind = FeedbackKind::Cells;
        c.page = 1;
        c.page_name = Some("Overview".into());
        c.action = Action::Relabel;
        c.replacement = Some("Gateway".into());
        c.comment = String::new();
        c.cells = vec![
            CellRef {
                id: "api".into(),
                kind: "vertex".into(),
                label: "API".into(),
                style: Some(format!("rounded=1;{}", "x=y;".repeat(60))),
                bounds: Some([40.0, 40.0, 120.0, 60.0]),
                line: Some(7),
                ..CellRef::default()
            },
            CellRef {
                id: "e1".into(),
                kind: "edge".into(),
                source: Some("api \"API\"".into()),
                ..CellRef::default()
            },
        ];
        let dir = tempfile::tempdir().unwrap();
        let out = all_text(&feedback_content(&[c.clone()], &status(), dir.path()));
        assert!(out.contains("## [c1] page 1 \"Overview\" · 2 cell(s)"), "{out}");
        assert!(
            out.contains("vertex `api` \"API\" (line 7) at (40, 40) 120×60 · style: rounded=1;"),
            "{out}"
        );
        assert!(
            out.contains("edge `e1` (no label) from api \"API\" to (loose end)"),
            "{out}"
        );
        assert!(out.contains("change the label to \"Gateway\""), "{out}");
        assert!(out.contains("get_comments"), "long style was shortened: {out}");
        let full = all_text(&details_content(&[c], dir.path()));
        assert!(full.contains(&"x=y;".repeat(60)));
    }

    #[test]
    fn area_comments_carry_the_screenshot() {
        let mut c = item("c2");
        c.kind = FeedbackKind::Area;
        c.page = 1;
        c.rect = Some([10.0, 20.0, 300.0, 200.0]);
        c.image = Some("iVBORw0KGgo=".into());
        c.preview = Some("cHJldmlldw==".into());
        let dir = tempfile::tempdir().unwrap();
        let blocks = feedback_content(&[c], &status(), dir.path());
        let out = all_text(&blocks);
        assert!(out.contains("Area: x=10 y=20 w=300 h=200"), "{out}");
        assert!(out.contains("Screenshot file:"));
        assert!(dir.path().join("c2.png").exists());
        assert!(
            blocks
                .iter()
                .any(|b| b["type"] == "image" && b["data"] == "cHJldmlldw==")
        );
    }

    #[test]
    fn groups_list_what_they_contain() {
        let mut c = item("c4");
        c.cells = vec![CellRef {
            id: "g1".into(),
            kind: "group".into(),
            children: (0..10).map(|i| format!("s{i} \"Shape {i}\"")).collect(),
            ..CellRef::default()
        }];
        let dir = tempfile::tempdir().unwrap();
        let out = all_text(&feedback_content(std::slice::from_ref(&c), &status(), dir.path()));
        assert!(out.contains("group `g1` (no label)"), "{out}");
        assert!(out.contains("contains s0 \"Shape 0\", s1 \"Shape 1\""), "{out}");
        assert!(out.contains("+2 more"), "{out}");
        let full = all_text(&details_content(&[c], dir.path()));
        assert!(full.contains("s9 \"Shape 9\""), "{full}");
    }

    #[test]
    fn sketches_are_described_shape_by_shape() {
        use crate::feedback::{ShapeKind, SketchShape};
        let mut c = item("c7");
        c.kind = FeedbackKind::Area;
        c.page = 1;
        c.rect = Some([0.0, 0.0, 400.0, 200.0]);
        c.image = Some(base64::engine::general_purpose::STANDARD.encode(b"SKETCH"));
        c.clean = Some(base64::engine::general_purpose::STANDARD.encode(b"CLEAN"));
        c.shapes = vec![
            SketchShape {
                kind: ShapeKind::Arrow,
                bounds: [10.0, 20.0, 200.0, 0.0],
                from: Some([10.0, 20.0]),
                to: Some([210.0, 20.0]),
                from_cell: Some("`api` \"API\"".into()),
                ..SketchShape::default()
            },
            SketchShape {
                kind: ShapeKind::Pen,
                closed: true,
                bounds: [0.0, 0.0, 90.0, 60.0],
                cells: vec!["`db` \"DB\"".into()],
                ..SketchShape::default()
            },
            SketchShape {
                kind: ShapeKind::Rect,
                bounds: [5.0, 5.0, 10.0, 10.0],
                ..SketchShape::default()
            },
            SketchShape {
                kind: ShapeKind::Text,
                label: Some("cache?".into()),
                ..SketchShape::default()
            },
        ];
        let dir = tempfile::tempdir().unwrap();
        let out = all_text(&feedback_content(std::slice::from_ref(&c), &status(), dir.path()));
        assert!(out.contains("## [c7] page 1 · sketch"), "{out}");
        assert!(
            out.contains("arrow from (10, 20) `api` \"API\" to (210, 20) (empty canvas)"),
            "{out}"
        );
        assert!(out.contains("loop 90×60 at (0, 0), around `db` \"DB\""), "{out}");
        assert!(
            out.contains("rectangle 10×10 at (5, 5), around empty canvas"),
            "{out}"
        );
        assert!(out.contains("note \"cache?\""), "{out}");
        assert!(out.contains("Without the sketch:"), "{out}");
        assert!(dir.path().join("c7-clean.png").exists());
        let full = details_content(&[c], dir.path());
        let images = full.iter().filter(|b| b["type"] == "image").count();
        assert_eq!(images, 2, "with and without the sketch");
    }

    #[test]
    fn sketch_shapes_deserialize_from_the_viewer() {
        let json = r#"{"id":"c1","kind":"area","shapes":[{"type":"arrow","bounds":[1,2,3,4],"from":[1,2],
            "to":[4,6],"fromCell":"`a` \"A\"","cells":[]},{"type":"text","bounds":[0,0,0,0],"label":"x"}]}"#;
        let it: FeedbackItem = serde_json::from_str(json).unwrap();
        assert_eq!(it.shapes.len(), 2);
        assert_eq!(it.shapes[0].kind, ShapeKind::Arrow);
        assert_eq!(it.shapes[0].from_cell.as_deref(), Some("`a` \"A\""));
        assert_eq!(it.shapes[1].label.as_deref(), Some("x"));
    }

    #[test]
    fn empty_wait_says_keep_waiting_and_shows_problems() {
        let mut st = status();
        st.error = Some("page 1: duplicate cell id `a`".into());
        let out = all_text(&feedback_content(&[], &st, Path::new("/nonexistent")));
        assert!(
            out.contains("Keep waiting") && out.contains("\"/x/a.drawio\""),
            "{out}"
        );
        assert!(out.contains("duplicate cell id"), "{out}");
    }

    /// Regression: a long label with `&nbsp;` (a 2-byte space) crashed the app.
    #[test]
    fn shortens_at_multibyte_spaces() {
        let label = format!("{}\u{a0}{}", "x".repeat(70), "y".repeat(100));
        let (out, cut) = shorten(&label, 120);
        assert!(cut);
        assert!(out.starts_with(&format!("{} … [+", "x".repeat(70))), "{out}");
    }

    #[test]
    fn tells_the_agent_about_user_edits() {
        assert_eq!(user_edit_note(None), "");
        let few = user_edit_note(Some(&["a".into(), "b".into()]));
        assert!(
            few.contains("(cells `a`, `b`)") && few.contains("Re-read the file"),
            "{few}"
        );
        let many: Vec<String> = (0..20).map(|i| i.to_string()).collect();
        assert!(user_edit_note(Some(&many)).contains("… +5"));
        assert!(!user_edit_note(Some(&[])).contains("cells"));
    }

    #[test]
    fn sanitizes_ids() {
        assert_eq!(sanitize("../../etc/passwd"), "etcpasswd");
    }
}

#[cfg(test)]
mod properties {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        /// Shortening works on any Unicode (never splits a character) and really shortens.
        #[test]
        fn shorten_is_safe_and_bounded(s in "\\PC{0,300}", limit in 1usize..120) {
            let (out, cut) = shorten(&s, limit);
            prop_assert_eq!(cut, s.chars().count() > limit);
            if cut {
                prop_assert!(out.contains(" … [+"));
                let kept = out.split(" … [+").next().unwrap();
                prop_assert!(kept.chars().count() <= limit);
                prop_assert!(s.starts_with(kept.trim_end()));
            } else {
                prop_assert_eq!(out, s);
            }
        }

        /// Screenshot file names from comment ids never escape the image folder.
        #[test]
        fn sanitized_ids_are_plain_file_names(id in "\\PC{0,100}") {
            let s = sanitize(&id);
            prop_assert!(s.len() <= 64);
            prop_assert!(s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        }
    }
}
