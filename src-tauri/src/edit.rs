//! Structured, lossless batch editing for `.drawio` XML files.
//!
//! Designed for complex diagrams with many combined shapes (containers, groups,
//! swimlanes, multi-page files, `<object>` wrappers) and large graphs (thousands
//! of cells). Untouched pages and untouched cells are copied verbatim from the
//! original XML (copy-on-write), while modified and newly inserted cells are
//! serialized cleanly with proper XML escaping and draw.io z-order rules.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;
use std::ops::Range;

use serde::Deserialize;
use serde_json::Value;

/// Page selector: 1-based page number, page `name`, or page `id`.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum PageRef {
    Number(u32),
    Name(String),
}

/// A style attribute value in `style.set`.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum StyleValue {
    Str(String),
    Num(f64),
    Bool(bool),
}

impl StyleValue {
    fn to_drawio(&self) -> String {
        match self {
            Self::Str(s) => s.clone(),
            Self::Num(n) => fmt_num(*n),
            Self::Bool(b) => if *b { "1" } else { "0" }.to_owned(),
        }
    }
}

/// Alignment axis for [`EditOp::Align`].
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AlignAxis {
    Left,
    Center,
    Right,
    Top,
    Middle,
    Bottom,
}

/// Distribution axis for [`EditOp::Align`].
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DistributeAxis {
    Horizontal,
    Vertical,
}

/// One atomic operation in an [`apply`] batch.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum EditOp {
    /// Add a vertex (shape, container, text box).
    AddVertex {
        id: Option<String>,
        page: Option<PageRef>,
        parent: Option<String>,
        #[serde(default)]
        label: Option<String>,
        #[serde(default)]
        style: Option<String>,
        x: f64,
        y: f64,
        w: Option<f64>,
        h: Option<f64>,
    },
    /// Add an edge (connector/arrow) between `source` and `target`.
    AddEdge {
        id: Option<String>,
        page: Option<PageRef>,
        parent: Option<String>,
        source: Option<String>,
        target: Option<String>,
        label: Option<String>,
        style: Option<String>,
        points: Option<Vec<[f64; 2]>>,
    },
    /// Replace a cell's label (updates `<object label>` when wrapped, else `<mxCell value>`).
    Relabel {
        id: String,
        label: String,
        page: Option<PageRef>,
    },
    /// Merge, remove or replace draw.io style keys on one or more cells.
    Style {
        id: Option<String>,
        ids: Option<Vec<String>>,
        set: Option<BTreeMap<String, StyleValue>>,
        unset: Option<Vec<String>>,
        replace: Option<String>,
        page: Option<PageRef>,
    },
    /// Move (`x`/`y` or relative `dx`/`dy`) and/or resize (`w`/`h`) one or more cells.
    Geometry {
        id: Option<String>,
        ids: Option<Vec<String>>,
        x: Option<f64>,
        y: Option<f64>,
        w: Option<f64>,
        h: Option<f64>,
        dx: Option<f64>,
        dy: Option<f64>,
        page: Option<PageRef>,
    },
    /// Reconnect an edge's `source`, `target` (use JSON `null` to detach) or `points`.
    Connect {
        id: String,
        #[serde(default, deserialize_with = "deserialize_field_patch")]
        source: FieldPatch,
        #[serde(default, deserialize_with = "deserialize_field_patch")]
        target: FieldPatch,
        points: Option<Vec<[f64; 2]>>,
        page: Option<PageRef>,
    },
    /// Move cell(s) into a container/group (or `"default"` for the page's default layer).
    Reparent {
        id: Option<String>,
        ids: Option<Vec<String>>,
        parent: String,
        keep_position: Option<bool>,
        page: Option<PageRef>,
    },
    /// Combine multiple cells into a new container/group/swimlane, keeping visual positions.
    Group {
        id: Option<String>,
        ids: Vec<String>,
        label: Option<String>,
        style: Option<String>,
        padding: Option<f64>,
        page: Option<PageRef>,
    },
    /// Dissolve a group/container, promoting its children to its parent and deleting the shell.
    Ungroup { id: String, page: Option<PageRef> },
    /// Align and/or evenly distribute multiple vertex cells without overlapping.
    Align {
        ids: Vec<String>,
        axis: Option<AlignAxis>,
        distribute: Option<DistributeAxis>,
        gap: Option<f64>,
        page: Option<PageRef>,
    },
    /// Delete cell(s), optionally cascading to descendants and connected edges (default `true`).
    Delete {
        ids: Vec<String>,
        cascade: Option<bool>,
        page: Option<PageRef>,
    },
    /// Append a new empty diagram page to `<mxfile>`.
    AddPage { name: String, id: Option<String> },
}

/// Tri-state JSON field patch: omitted (`Keep`), explicit `null` (`Clear`), or `"id"` (`Set`).
#[derive(Debug, Clone, Default)]
pub enum FieldPatch {
    #[default]
    Keep,
    Clear,
    Set(String),
}

fn deserialize_field_patch<'de, D>(deserializer: D) -> Result<FieldPatch, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(match Option::<String>::deserialize(deserializer)? {
        Some(s) => FieldPatch::Set(s),
        None => FieldPatch::Clear,
    })
}

/// Result of applying an [`EditOp`] batch.
#[derive(Debug, Clone)]
pub struct EditOutcome {
    pub xml: String,
    pub created_cells: Vec<String>,
    pub changed_cells: Vec<String>,
    pub deleted_cells: Vec<String>,
    pub uncompressed: bool,
}

/// Materialized editable cell (only created on demand when a cell is mutated or inserted).
#[derive(Debug, Clone)]
struct MaterializedCell {
    /// Wrapper tag (`"object"` or `"UserObject"`) if the `<mxCell>` is wrapped.
    wrapper_tag: Option<String>,
    wrapper_attrs: Vec<(String, String)>,
    cell_attrs: Vec<(String, String)>,
    geometry: Option<GeometryData>,
    /// Extra child XML inside `<mxCell>` other than `<mxGeometry>` (preserved verbatim).
    extra_cell_children: String,
    /// Extra child XML inside wrapper other than `<mxCell>` (preserved verbatim).
    extra_wrapper_children: String,
}

#[derive(Debug, Clone)]
struct GeometryData {
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    relative: bool,
    /// Other `<mxGeometry>` attributes (`as="geometry"`, etc.).
    extra_attrs: Vec<(String, String)>,
    /// Optional replacement waypoints (`Some(pts)` overrides `raw_inner`).
    points: Option<Vec<[f64; 2]>>,
    /// Original inner XML of `<mxGeometry>` (preserved unless `points` is overwritten).
    raw_inner: String,
}

impl GeometryData {
    fn rect(&self) -> Option<[f64; 4]> {
        if self.relative {
            return None;
        }
        Some([
            self.x.unwrap_or(0.0),
            self.y.unwrap_or(0.0),
            self.width?,
            self.height?,
        ])
    }
}

/// One cell slot in an [`EditablePage`]: copy-on-write over the source XML.
#[derive(Debug, Clone)]
struct CellSlot {
    id: String,
    parent: Option<String>,
    source: Option<String>,
    target: Option<String>,
    edge: bool,
    /// Cached local geometry `[x, y, w, h]` (always kept in sync with edits).
    geom: Option<[f64; 4]>,
    /// Original byte range in source XML (`None` for newly created cells).
    raw: Option<Range<usize>>,
    /// Materialized data once mutated or created (`None` while untouched).
    edited: Option<MaterializedCell>,
    deleted: bool,
}

#[derive(Debug)]
struct EditablePage {
    id: Option<String>,
    name: String,
    /// Full byte range of `<diagram>...</diagram>` (or bare `<mxGraphModel>`).
    page_range: Range<usize>,
    /// Byte range of `<root>...</root>` (or `<root/>`) inside source XML.
    root_range: Range<usize>,
    /// Opening `<root ...>` tag text (without closing `</root>`).
    root_open_tag: String,
    /// Non-cell elements/comments before/between cells are preserved if page is untouched.
    cells: Vec<CellSlot>,
    /// Cell id → slot index in `cells` (only active, non-deleted cells).
    index: HashMap<String, usize>,
    /// Root cell id (the cell with `parent == None`, e.g. `"0"` or `"c0"`).
    root_cell_id: Option<String>,
    /// Default drawing layer id (e.g. `"1"` or `"c1"`).
    default_layer_id: String,
    dirty: bool,
}

struct NewPage {
    id: String,
    xml: String,
}

/// Apply `ops` atomically to `xml`. Automatically uncompresses compressed pages if needed.
///
/// `default_page` is used for operations that do not specify their own `page`
/// (typically the viewer's current 1-based page).
#[allow(clippy::too_many_lines)]
pub fn apply(xml: &str, default_page: Option<&PageRef>, ops: &[EditOp]) -> Result<EditOutcome, String> {
    if ops.is_empty() {
        return Err("ops must not be empty".into());
    }
    // Parse once on the fast path; only uncompress + re-parse if a page is actually compressed.
    let initial_doc = roxmltree::Document::parse(xml).map_err(|e| format!("invalid XML: {e}"))?;
    let has_compressed = initial_doc.root_element().has_tag_name("mxfile")
        && initial_doc
            .root_element()
            .children()
            .filter(|n| n.has_tag_name("diagram"))
            .any(|d| {
                !d.children().any(|n| n.has_tag_name("mxGraphModel"))
                    && d.children()
                        .filter(roxmltree::Node::is_text)
                        .filter_map(|n| n.text())
                        .any(|t| !t.trim().is_empty())
            });
    let (source_owned, uncompressed) = if has_compressed {
        match crate::diagram::uncompress_file(xml)? {
            Some(plain) => (Some(plain), true),
            None => (None, false),
        }
    } else {
        (None, false)
    };
    let reparsed_doc;
    let (source, doc) = match source_owned.as_deref() {
        Some(plain) => {
            reparsed_doc = roxmltree::Document::parse(plain).map_err(|e| format!("invalid XML: {e}"))?;
            (plain, &reparsed_doc)
        }
        None => (xml, &initial_doc),
    };
    let root_el = doc.root_element();
    let is_mxfile = match root_el.tag_name().name() {
        "mxfile" => true,
        "mxGraphModel" => false,
        other => return Err(format!("not a draw.io file: root element is <{other}>")),
    };

    let mut pages = parse_editable_pages(doc, source, is_mxfile)?;
    let mut new_pages: Vec<NewPage> = Vec::new();
    let mut created_cells: Vec<String> = Vec::new();
    let mut changed_cells: Vec<String> = Vec::new();
    let mut deleted_cells: Vec<String> = Vec::new();
    let mut changed_set: HashSet<String> = HashSet::new();
    let mut next_auto_id = 1usize;

    let mut record_changed = |id: &str| {
        if changed_set.insert(id.to_owned()) {
            changed_cells.push(id.to_owned());
        }
    };

    for (op_idx, op) in ops.iter().enumerate() {
        let ctx = |msg: String| format!("op #{} failed: {msg}", op_idx + 1);
        match op {
            EditOp::AddPage { name, id } => {
                if !is_mxfile {
                    return Err(ctx("cannot add a page to a bare <mxGraphModel> file".into()));
                }
                let trimmed = name.trim();
                if trimmed.is_empty() {
                    return Err(ctx("page name must not be empty".into()));
                }
                let page_id = if let Some(s) = id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    s.to_owned()
                } else {
                    let mut n = pages.len() + new_pages.len() + 1;
                    loop {
                        let cand = format!("page-{n}");
                        let exists = pages.iter().any(|p| p.id.as_deref() == Some(&cand))
                            || new_pages.iter().any(|p| p.id == cand);
                        if !exists {
                            break cand;
                        }
                        n += 1;
                    }
                };
                let page_xml = format!(
                    "  <diagram id=\"{}\" name=\"{}\">\n    \
                     <mxGraphModel dx=\"1200\" dy=\"800\" grid=\"1\" gridSize=\"10\" guides=\"1\" \
                     tooltips=\"1\" connect=\"1\" arrows=\"1\" fold=\"1\" page=\"1\" pageScale=\"1\" \
                     pageWidth=\"1100\" pageHeight=\"700\" math=\"0\" shadow=\"0\">\n      \
                       <root>\n        \
                         <mxCell id=\"0\" />\n        \
                         <mxCell id=\"1\" parent=\"0\" />\n      \
                       </root>\n    \
                     </mxGraphModel>\n  \
                     </diagram>\n",
                    xml_escape_attr(&page_id),
                    xml_escape_attr(trimmed),
                );
                new_pages.push(NewPage {
                    id: page_id,
                    xml: page_xml,
                });
            }
            EditOp::AddVertex {
                id,
                page,
                parent,
                label,
                style,
                x,
                y,
                w,
                h,
            } => {
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                let cell_id = allocate_id(p, id.as_deref(), "n", &mut next_auto_id).map_err(&ctx)?;
                let parent_id = resolve_parent(p, parent.as_deref()).map_err(&ctx)?;
                let width = w.unwrap_or(120.0);
                let height = h.unwrap_or(60.0);
                let style_str = style
                    .clone()
                    .unwrap_or_else(|| "rounded=1;whiteSpace=wrap;html=1;".to_owned());
                let mut cell_attrs = vec![("id".into(), cell_id.clone())];
                if let Some(lbl) = label.as_deref() {
                    cell_attrs.push(("value".into(), lbl.to_owned()));
                }
                cell_attrs.push(("style".into(), style_str));
                cell_attrs.push(("vertex".into(), "1".into()));
                cell_attrs.push(("parent".into(), parent_id.clone()));
                let mat = MaterializedCell {
                    wrapper_tag: None,
                    wrapper_attrs: Vec::new(),
                    cell_attrs,
                    geometry: Some(GeometryData {
                        x: Some(*x),
                        y: Some(*y),
                        width: Some(width),
                        height: Some(height),
                        relative: false,
                        extra_attrs: vec![("as".into(), "geometry".into())],
                        points: None,
                        raw_inner: String::new(),
                    }),
                    extra_cell_children: String::new(),
                    extra_wrapper_children: String::new(),
                };
                let slot_idx = p.cells.len();
                p.cells.push(CellSlot {
                    id: cell_id.clone(),
                    parent: Some(parent_id),
                    source: None,
                    target: None,
                    edge: false,
                    geom: Some([*x, *y, width, height]),
                    raw: None,
                    edited: Some(mat),
                    deleted: false,
                });
                p.index.insert(cell_id.clone(), slot_idx);
                p.dirty = true;
                created_cells.push(cell_id.clone());
                record_changed(&cell_id);
            }
            EditOp::AddEdge {
                id,
                page,
                parent,
                source,
                target,
                label,
                style,
                points,
            } => {
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                let cell_id = allocate_id(p, id.as_deref(), "e", &mut next_auto_id).map_err(&ctx)?;
                if let Some(s) = source.as_deref()
                    && !p.index.contains_key(s)
                {
                    return Err(ctx(format!("edge source `{s}` does not exist")));
                }
                if let Some(t) = target.as_deref()
                    && !p.index.contains_key(t)
                {
                    return Err(ctx(format!("edge target `{t}` does not exist")));
                }
                let parent_id = resolve_parent(p, parent.as_deref()).map_err(&ctx)?;
                let style_str = style.clone().unwrap_or_else(|| {
                    "edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;endArrow=classic;".to_owned()
                });
                let mut cell_attrs = vec![("id".into(), cell_id.clone())];
                if let Some(lbl) = label.as_deref() {
                    cell_attrs.push(("value".into(), lbl.to_owned()));
                }
                cell_attrs.push(("style".into(), style_str));
                cell_attrs.push(("edge".into(), "1".into()));
                cell_attrs.push(("parent".into(), parent_id.clone()));
                if let Some(s) = source.as_deref() {
                    cell_attrs.push(("source".into(), s.to_owned()));
                }
                if let Some(t) = target.as_deref() {
                    cell_attrs.push(("target".into(), t.to_owned()));
                }
                let mat = MaterializedCell {
                    wrapper_tag: None,
                    wrapper_attrs: Vec::new(),
                    cell_attrs,
                    geometry: Some(GeometryData {
                        x: None,
                        y: None,
                        width: None,
                        height: None,
                        relative: true,
                        extra_attrs: vec![("as".into(), "geometry".into())],
                        points: points.clone(),
                        raw_inner: String::new(),
                    }),
                    extra_cell_children: String::new(),
                    extra_wrapper_children: String::new(),
                };
                let slot_idx = p.cells.len();
                p.cells.push(CellSlot {
                    id: cell_id.clone(),
                    parent: Some(parent_id),
                    source: source.clone(),
                    target: target.clone(),
                    edge: true,
                    geom: None,
                    raw: None,
                    edited: Some(mat),
                    deleted: false,
                });
                p.index.insert(cell_id.clone(), slot_idx);
                p.dirty = true;
                created_cells.push(cell_id.clone());
                record_changed(&cell_id);
            }
            EditOp::Relabel { id, label, page } => {
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                let slot = get_cell_mut(p, id).map_err(&ctx)?;
                ensure_materialized(slot, source).map_err(&ctx)?;
                let mat = slot.edited.as_mut().unwrap();
                if mat.wrapper_tag.is_some() {
                    set_attr(&mut mat.wrapper_attrs, "label", label);
                } else {
                    set_attr(&mut mat.cell_attrs, "value", label);
                }
                p.dirty = true;
                record_changed(id);
            }
            EditOp::Style {
                id,
                ids,
                set,
                unset,
                replace,
                page,
            } => {
                let targets = collect_targets(id.as_deref(), ids.as_deref()).map_err(&ctx)?;
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                for target_id in &targets {
                    let slot = get_cell_mut(p, target_id).map_err(&ctx)?;
                    ensure_materialized(slot, source).map_err(&ctx)?;
                    let mat = slot.edited.as_mut().unwrap();
                    let new_style = if let Some(rep) = replace {
                        rep.clone()
                    } else {
                        let cur = get_attr(&mat.cell_attrs, "style").unwrap_or_default();
                        merge_style(cur, set.as_ref(), unset.as_deref())
                    };
                    set_attr(&mut mat.cell_attrs, "style", &new_style);
                    record_changed(target_id);
                }
                p.dirty = true;
            }
            EditOp::Geometry {
                id,
                ids,
                x,
                y,
                w,
                h,
                dx,
                dy,
                page,
            } => {
                let targets = collect_targets(id.as_deref(), ids.as_deref()).map_err(&ctx)?;
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                for target_id in &targets {
                    let slot = get_cell_mut(p, target_id).map_err(&ctx)?;
                    ensure_materialized(slot, source).map_err(&ctx)?;
                    let mat = slot.edited.as_mut().unwrap();
                    let g = mat.geometry.get_or_insert_with(|| GeometryData {
                        x: Some(0.0),
                        y: Some(0.0),
                        width: Some(120.0),
                        height: Some(60.0),
                        relative: false,
                        extra_attrs: vec![("as".into(), "geometry".into())],
                        points: None,
                        raw_inner: String::new(),
                    });
                    if let Some(nx) = x {
                        g.x = Some(*nx);
                    }
                    if let Some(ny) = y {
                        g.y = Some(*ny);
                    }
                    if let Some(ddx) = dx {
                        g.x = Some(g.x.unwrap_or(0.0) + *ddx);
                    }
                    if let Some(ddy) = dy {
                        g.y = Some(g.y.unwrap_or(0.0) + *ddy);
                    }
                    if let Some(nw) = w {
                        g.width = Some(*nw);
                    }
                    if let Some(nh) = h {
                        g.height = Some(*nh);
                    }
                    slot.geom = g.rect();
                    record_changed(target_id);
                }
                p.dirty = true;
            }
            EditOp::Connect {
                id,
                source: new_source,
                target: new_target,
                points,
                page,
            } => {
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                if let FieldPatch::Set(s) = new_source
                    && !p.index.contains_key(s.as_str())
                {
                    return Err(ctx(format!("edge source `{s}` does not exist")));
                }
                if let FieldPatch::Set(t) = new_target
                    && !p.index.contains_key(t.as_str())
                {
                    return Err(ctx(format!("edge target `{t}` does not exist")));
                }
                let slot = get_cell_mut(p, id).map_err(&ctx)?;
                ensure_materialized(slot, source).map_err(&ctx)?;
                let mat = slot.edited.as_mut().unwrap();
                match new_source {
                    FieldPatch::Keep => {}
                    FieldPatch::Set(s) => {
                        set_attr(&mut mat.cell_attrs, "source", s);
                        slot.source = Some(s.clone());
                    }
                    FieldPatch::Clear => {
                        remove_attr(&mut mat.cell_attrs, "source");
                        slot.source = None;
                    }
                }
                match new_target {
                    FieldPatch::Keep => {}
                    FieldPatch::Set(t) => {
                        set_attr(&mut mat.cell_attrs, "target", t);
                        slot.target = Some(t.clone());
                    }
                    FieldPatch::Clear => {
                        remove_attr(&mut mat.cell_attrs, "target");
                        slot.target = None;
                    }
                }
                if let Some(pts) = points {
                    let g = mat.geometry.get_or_insert_with(|| GeometryData {
                        x: None,
                        y: None,
                        width: None,
                        height: None,
                        relative: true,
                        extra_attrs: vec![("as".into(), "geometry".into())],
                        points: None,
                        raw_inner: String::new(),
                    });
                    g.points = Some(pts.clone());
                }
                p.dirty = true;
                record_changed(id);
            }
            EditOp::Reparent {
                id,
                ids,
                parent,
                keep_position,
                page,
            } => {
                let targets = collect_targets(id.as_deref(), ids.as_deref()).map_err(&ctx)?;
                let keep_pos = keep_position.unwrap_or(true);
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                let new_parent = if parent == "default" {
                    p.default_layer_id.clone()
                } else {
                    resolve_parent(p, Some(parent.as_str())).map_err(&ctx)?
                };
                let new_parent_abs = abs_origin(p, &new_parent);
                for target_id in &targets {
                    ensure_not_structural(p, target_id).map_err(&ctx)?;
                    if target_id == &new_parent || is_descendant(p, &new_parent, target_id) {
                        return Err(ctx(format!(
                            "cannot reparent `{target_id}` into `{new_parent}` (would create a cycle)"
                        )));
                    }
                    let old_abs = keep_pos.then(|| abs_bounds(p, target_id)).flatten();
                    let slot = get_cell_mut(p, target_id).map_err(&ctx)?;
                    ensure_materialized(slot, source).map_err(&ctx)?;
                    let mat = slot.edited.as_mut().unwrap();
                    set_attr(&mut mat.cell_attrs, "parent", &new_parent);
                    slot.parent = Some(new_parent.clone());
                    if let Some([ax, ay, _, _]) = old_abs
                        && let Some(g) = mat.geometry.as_mut()
                        && !g.relative
                    {
                        g.x = Some(ax - new_parent_abs[0]);
                        g.y = Some(ay - new_parent_abs[1]);
                        slot.geom = g.rect();
                    }
                    record_changed(target_id);
                }
                p.dirty = true;
            }
            EditOp::Group {
                id,
                ids,
                label,
                style,
                padding,
                page,
            } => {
                if ids.is_empty() {
                    return Err(ctx("group requires at least one cell id".into()));
                }
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                let group_id = allocate_id(p, id.as_deref(), "g", &mut next_auto_id).map_err(&ctx)?;
                let mut member_set = HashSet::with_capacity(ids.len());
                let mut earliest_slot = p.cells.len();
                let mut common_parent: Option<String> = None;
                let mut min_x = f64::INFINITY;
                let mut min_y = f64::INFINITY;
                let mut max_x = f64::NEG_INFINITY;
                let mut max_y = f64::NEG_INFINITY;

                for mid in ids {
                    ensure_not_structural(p, mid).map_err(&ctx)?;
                    let Some(&slot_idx) = p.index.get(mid.as_str()) else {
                        return Err(ctx(format!("cell `{mid}` not found")));
                    };
                    earliest_slot = earliest_slot.min(slot_idx);
                    let cell_parent = p.cells[slot_idx]
                        .parent
                        .clone()
                        .unwrap_or_else(|| p.default_layer_id.clone());
                    match &common_parent {
                        None => common_parent = Some(cell_parent),
                        Some(cp) if cp != &cell_parent => {
                            common_parent = Some(p.default_layer_id.clone());
                        }
                        _ => {}
                    }
                    if let Some([ax, ay, w, h]) = abs_bounds(p, mid) {
                        min_x = min_x.min(ax);
                        min_y = min_y.min(ay);
                        max_x = max_x.max(ax + w);
                        max_y = max_y.max(ay + h);
                    }
                    member_set.insert(mid.clone());
                }
                if !min_x.is_finite() {
                    return Err(ctx("none of the grouped cells have vertex geometry".into()));
                }
                let pad = padding.unwrap_or(20.0).max(0.0);
                let has_label = label.as_deref().is_some_and(|l| !l.is_empty());
                let group_style = style.clone().unwrap_or_else(|| {
                    if has_label {
                        "swimlane;whiteSpace=wrap;html=1;rounded=1;startSize=28;fillColor=#f5f5f5;strokeColor=#666666;"
                            .to_owned()
                    } else {
                        "rounded=1;whiteSpace=wrap;html=1;container=1;collapsible=0;dashed=1;fillColor=none;strokeColor=#666666;"
                            .to_owned()
                    }
                });
                let header = style_number(&group_style, "startSize")
                    .or_else(|| group_style.contains("swimlane").then_some(28.0))
                    .unwrap_or(0.0);
                let parent_id = common_parent.unwrap_or_else(|| p.default_layer_id.clone());
                let parent_abs = abs_origin(p, &parent_id);
                let group_abs_x = min_x - pad;
                let group_abs_y = min_y - pad - header;
                let gw = (max_x - min_x) + pad * 2.0;
                let gh = (max_y - min_y) + pad * 2.0 + header;
                let gx = group_abs_x - parent_abs[0];
                let gy = group_abs_y - parent_abs[1];

                // Compute absolute bounds of every member BEFORE mutating parents
                let member_abs: HashMap<String, [f64; 4]> = member_set
                    .iter()
                    .filter_map(|mid| abs_bounds(p, mid).map(|b| (mid.clone(), b)))
                    .collect();

                let mut cell_attrs = vec![("id".into(), group_id.clone())];
                if let Some(lbl) = label.as_deref() {
                    cell_attrs.push(("value".into(), lbl.to_owned()));
                }
                cell_attrs.push(("style".into(), group_style));
                cell_attrs.push(("vertex".into(), "1".into()));
                cell_attrs.push(("parent".into(), parent_id.clone()));
                let group_slot = CellSlot {
                    id: group_id.clone(),
                    parent: Some(parent_id),
                    source: None,
                    target: None,
                    edge: false,
                    geom: Some([gx, gy, gw, gh]),
                    raw: None,
                    edited: Some(MaterializedCell {
                        wrapper_tag: None,
                        wrapper_attrs: Vec::new(),
                        cell_attrs,
                        geometry: Some(GeometryData {
                            x: Some(gx),
                            y: Some(gy),
                            width: Some(gw),
                            height: Some(gh),
                            relative: false,
                            extra_attrs: vec![("as".into(), "geometry".into())],
                            points: None,
                            raw_inner: String::new(),
                        }),
                        extra_cell_children: String::new(),
                        extra_wrapper_children: String::new(),
                    }),
                    deleted: false,
                };
                // Insert BEFORE the earliest member so the container renders behind its children
                p.cells.insert(earliest_slot, group_slot);
                rebuild_index(p);

                for mid in &member_set {
                    let slot = get_cell_mut(p, mid).map_err(&ctx)?;
                    ensure_materialized(slot, source).map_err(&ctx)?;
                    let mat = slot.edited.as_mut().unwrap();
                    set_attr(&mut mat.cell_attrs, "parent", &group_id);
                    slot.parent = Some(group_id.clone());
                    if let Some([ax, ay, _, _]) = member_abs.get(mid)
                        && let Some(g) = mat.geometry.as_mut()
                        && !g.relative
                    {
                        g.x = Some(ax - group_abs_x);
                        g.y = Some(ay - group_abs_y);
                        slot.geom = g.rect();
                    }
                    record_changed(mid);
                }
                // Reparent edges whose both ends are inside the new group
                let internal_edges: Vec<String> = p
                    .cells
                    .iter()
                    .filter(|c| {
                        !c.deleted
                            && c.edge
                            && c.source.as_ref().is_some_and(|s| member_set.contains(s))
                            && c.target.as_ref().is_some_and(|t| member_set.contains(t))
                    })
                    .map(|c| c.id.clone())
                    .collect();
                for eid in internal_edges {
                    let slot = get_cell_mut(p, &eid).map_err(&ctx)?;
                    ensure_materialized(slot, source).map_err(&ctx)?;
                    let mat = slot.edited.as_mut().unwrap();
                    set_attr(&mut mat.cell_attrs, "parent", &group_id);
                    slot.parent = Some(group_id.clone());
                }

                p.dirty = true;
                created_cells.push(group_id.clone());
                record_changed(&group_id);
            }
            EditOp::Ungroup { id, page } => {
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                ensure_not_structural(p, id).map_err(&ctx)?;
                let Some(&gidx) = p.index.get(id.as_str()) else {
                    return Err(ctx(format!("group `{id}` not found")));
                };
                let target_parent = p.cells[gidx]
                    .parent
                    .clone()
                    .unwrap_or_else(|| p.default_layer_id.clone());
                let target_parent_abs = abs_origin(p, &target_parent);
                let children: Vec<(String, Option<[f64; 4]>)> = p
                    .cells
                    .iter()
                    .filter(|c| !c.deleted && c.parent.as_deref() == Some(id.as_str()))
                    .map(|c| (c.id.clone(), abs_bounds(p, &c.id)))
                    .collect();
                for (cid, old_abs) in children {
                    let slot = get_cell_mut(p, &cid).map_err(&ctx)?;
                    ensure_materialized(slot, source).map_err(&ctx)?;
                    let mat = slot.edited.as_mut().unwrap();
                    set_attr(&mut mat.cell_attrs, "parent", &target_parent);
                    slot.parent = Some(target_parent.clone());
                    if let Some([ax, ay, _, _]) = old_abs
                        && let Some(g) = mat.geometry.as_mut()
                        && !g.relative
                    {
                        g.x = Some(ax - target_parent_abs[0]);
                        g.y = Some(ay - target_parent_abs[1]);
                        slot.geom = g.rect();
                    }
                    record_changed(&cid);
                }
                // Delete the empty group shell (and any edges attached directly to the group shell)
                let to_delete = collect_deletions(p, std::slice::from_ref(id), true);
                for did in to_delete {
                    if let Some(idx) = p.index.remove(&did) {
                        p.cells[idx].deleted = true;
                        deleted_cells.push(did);
                    }
                }
                p.dirty = true;
            }
            EditOp::Align {
                ids,
                axis,
                distribute,
                gap,
                page,
            } => {
                if ids.len() < 2 {
                    return Err(ctx("align requires at least 2 cell ids".into()));
                }
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                let mut entries: Vec<(String, [f64; 4], [f64; 2])> = Vec::with_capacity(ids.len());
                for cid in ids {
                    let Some(ab) = abs_bounds(p, cid) else {
                        return Err(ctx(format!("cell `{cid}` has no vertex geometry")));
                    };
                    let parent_id = p
                        .index
                        .get(cid.as_str())
                        .and_then(|&i| p.cells[i].parent.as_deref())
                        .unwrap_or(&p.default_layer_id);
                    let po = abs_origin(p, parent_id);
                    entries.push((cid.clone(), ab, po));
                }
                #[allow(clippy::cast_precision_loss)]
                let count_f = entries.len() as f64;
                if let Some(ax) = axis {
                    match ax {
                        AlignAxis::Left => {
                            let target = entries.iter().map(|e| e.1[0]).fold(f64::INFINITY, f64::min);
                            for e in &mut entries {
                                e.1[0] = target;
                            }
                        }
                        AlignAxis::Center => {
                            let avg = entries.iter().map(|e| e.1[0] + e.1[2] / 2.0).sum::<f64>() / count_f;
                            for e in &mut entries {
                                e.1[0] = (avg - e.1[2] / 2.0).round();
                            }
                        }
                        AlignAxis::Right => {
                            let target = entries
                                .iter()
                                .map(|e| e.1[0] + e.1[2])
                                .fold(f64::NEG_INFINITY, f64::max);
                            for e in &mut entries {
                                e.1[0] = target - e.1[2];
                            }
                        }
                        AlignAxis::Top => {
                            let target = entries.iter().map(|e| e.1[1]).fold(f64::INFINITY, f64::min);
                            for e in &mut entries {
                                e.1[1] = target;
                            }
                        }
                        AlignAxis::Middle => {
                            let avg = entries.iter().map(|e| e.1[1] + e.1[3] / 2.0).sum::<f64>() / count_f;
                            for e in &mut entries {
                                e.1[1] = (avg - e.1[3] / 2.0).round();
                            }
                        }
                        AlignAxis::Bottom => {
                            let target = entries
                                .iter()
                                .map(|e| e.1[1] + e.1[3])
                                .fold(f64::NEG_INFINITY, f64::max);
                            for e in &mut entries {
                                e.1[1] = target - e.1[3];
                            }
                        }
                    }
                }
                if let Some(dist) = distribute {
                    #[allow(clippy::cast_precision_loss)]
                    let gaps = (entries.len() - 1) as f64;
                    match dist {
                        DistributeAxis::Horizontal => {
                            entries.sort_by(|a, b| a.1[0].total_cmp(&b.1[0]));
                            let mut cursor = entries[0].1[0];
                            let spacing = gap.unwrap_or_else(|| {
                                let total_w: f64 = entries.iter().map(|e| e.1[2]).sum();
                                let span = (entries.last().unwrap().1[0] + entries.last().unwrap().1[2])
                                    - entries[0].1[0];
                                ((span - total_w) / gaps).max(20.0)
                            });
                            for e in &mut entries {
                                e.1[0] = cursor.round();
                                cursor += e.1[2] + spacing;
                            }
                        }
                        DistributeAxis::Vertical => {
                            entries.sort_by(|a, b| a.1[1].total_cmp(&b.1[1]));
                            let mut cursor = entries[0].1[1];
                            let spacing = gap.unwrap_or_else(|| {
                                let total_h: f64 = entries.iter().map(|e| e.1[3]).sum();
                                let span = (entries.last().unwrap().1[1] + entries.last().unwrap().1[3])
                                    - entries[0].1[1];
                                ((span - total_h) / gaps).max(20.0)
                            });
                            for e in &mut entries {
                                e.1[1] = cursor.round();
                                cursor += e.1[3] + spacing;
                            }
                        }
                    }
                }
                for (cid, [ax, ay, _, _], [px, py]) in entries {
                    let slot = get_cell_mut(p, &cid).map_err(&ctx)?;
                    ensure_materialized(slot, source).map_err(&ctx)?;
                    let mat = slot.edited.as_mut().unwrap();
                    if let Some(g) = mat.geometry.as_mut() {
                        g.x = Some(ax - px);
                        g.y = Some(ay - py);
                        slot.geom = g.rect();
                    }
                    record_changed(&cid);
                }
                p.dirty = true;
            }
            EditOp::Delete { ids, cascade, page } => {
                if ids.is_empty() {
                    return Err(ctx("delete requires at least one cell id".into()));
                }
                let p = resolve_page_mut(&mut pages, page.as_ref().or(default_page)).map_err(&ctx)?;
                for id in ids {
                    ensure_not_structural(p, id).map_err(&ctx)?;
                    if !p.index.contains_key(id.as_str()) {
                        return Err(ctx(format!("cell `{id}` not found")));
                    }
                }
                let to_delete = collect_deletions(p, ids, cascade.unwrap_or(true));
                for did in to_delete {
                    if let Some(idx) = p.index.remove(&did) {
                        p.cells[idx].deleted = true;
                        deleted_cells.push(did);
                    }
                }
                p.dirty = true;
            }
        }
    }

    // Remove deleted ids from `changed_cells` so we don't ask the UI to flash deleted cells
    if !deleted_cells.is_empty() {
        let deleted_set: HashSet<&str> = deleted_cells.iter().map(String::as_str).collect();
        changed_cells.retain(|id| !deleted_set.contains(id.as_str()));
    }

    let out_xml = emit_xml(source, &pages, &new_pages, is_mxfile);
    Ok(EditOutcome {
        xml: out_xml,
        created_cells,
        changed_cells,
        deleted_cells,
        uncompressed,
    })
}

fn parse_editable_pages(
    doc: &roxmltree::Document,
    source: &str,
    is_mxfile: bool,
) -> Result<Vec<EditablePage>, String> {
    let root_el = doc.root_element();
    let mut pages = Vec::new();
    if is_mxfile {
        for (i, d) in root_el
            .children()
            .filter(|n| n.has_tag_name("diagram"))
            .enumerate()
        {
            let name = d
                .attribute("name")
                .map_or_else(|| format!("Page-{}", i + 1), str::to_owned);
            let id = d.attribute("id").map(str::to_owned);
            let model = d
                .children()
                .find(|n| n.has_tag_name("mxGraphModel"))
                .ok_or_else(|| format!("page {} \"{name}\" has no <mxGraphModel>", i + 1))?;
            pages.push(parse_page_node(id, name, d.range(), model, source)?);
        }
        if pages.is_empty() {
            return Err("<mxfile> contains no <diagram> page".into());
        }
    } else {
        pages.push(parse_page_node(
            None,
            "Page-1".into(),
            root_el.range(),
            root_el,
            source,
        )?);
    }
    Ok(pages)
}

fn parse_page_node(
    id: Option<String>,
    name: String,
    page_range: Range<usize>,
    model: roxmltree::Node,
    source: &str,
) -> Result<EditablePage, String> {
    let root = if model.has_tag_name("root") {
        model
    } else {
        model
            .children()
            .find(|n| n.has_tag_name("root"))
            .ok_or("<mxGraphModel> has no <root>")?
    };
    let root_range = root.range();
    let root_slice = &source[root_range.clone()];
    let open_end = root_slice.find('>').map_or(root_slice.len(), |i| i + 1);
    let root_open_tag = if root_slice[..open_end].ends_with("/>") {
        format!("{}>", root_slice[..open_end - 2].trim_end())
    } else {
        root_slice[..open_end].to_owned()
    };

    let mut cells = Vec::new();
    let mut index = HashMap::new();
    for node in root.children().filter(roxmltree::Node::is_element) {
        let (wrapper, cell) = match node.tag_name().name() {
            "mxCell" => (None, node),
            "object" | "UserObject" => match node.children().find(|n| n.has_tag_name("mxCell")) {
                Some(cell) => (Some(node), cell),
                None => continue,
            },
            _ => continue,
        };
        let cell_id = wrapper
            .and_then(|w| w.attribute("id"))
            .or_else(|| cell.attribute("id"))
            .ok_or("cell without id")?
            .to_owned();
        let geom = cell
            .children()
            .find(|n| n.has_tag_name("mxGeometry"))
            .and_then(|g| {
                if g.attribute("relative") == Some("1") {
                    return None;
                }
                let f = |a: &str| g.attribute(a).and_then(|v| v.parse::<f64>().ok());
                Some([
                    f("x").unwrap_or(0.0),
                    f("y").unwrap_or(0.0),
                    f("width")?,
                    f("height")?,
                ])
            });
        let slot_idx = cells.len();
        index.entry(cell_id.clone()).or_insert(slot_idx);
        cells.push(CellSlot {
            id: cell_id,
            parent: cell.attribute("parent").map(str::to_owned),
            source: cell.attribute("source").map(str::to_owned),
            target: cell.attribute("target").map(str::to_owned),
            edge: cell.attribute("edge") == Some("1"),
            geom,
            raw: Some(node.range()),
            edited: None,
            deleted: false,
        });
    }
    let root_cell_id = cells.iter().find(|c| c.parent.is_none()).map(|c| c.id.clone());
    let default_layer_id = root_cell_id
        .as_deref()
        .and_then(|rid| {
            cells
                .iter()
                .find(|c| c.parent.as_deref() == Some(rid))
                .map(|c| c.id.clone())
        })
        .unwrap_or_else(|| "1".to_owned());

    Ok(EditablePage {
        id,
        name,
        page_range,
        root_range,
        root_open_tag,
        cells,
        index,
        root_cell_id,
        default_layer_id,
        dirty: false,
    })
}

fn rebuild_index(page: &mut EditablePage) {
    page.index.clear();
    for (i, c) in page.cells.iter().enumerate() {
        if !c.deleted {
            page.index.entry(c.id.clone()).or_insert(i);
        }
    }
}

fn resolve_page_mut<'a>(
    pages: &'a mut [EditablePage],
    sel: Option<&PageRef>,
) -> Result<&'a mut EditablePage, String> {
    let idx = match sel {
        None => 0,
        Some(PageRef::Number(n)) => {
            let i = usize::try_from(*n)
                .ok()
                .and_then(|n| n.checked_sub(1))
                .ok_or_else(|| format!("invalid page number {n}"))?;
            if i >= pages.len() {
                return Err(format!(
                    "page {n} does not exist (diagram has {} pages)",
                    pages.len()
                ));
            }
            i
        }
        Some(PageRef::Name(name)) => pages
            .iter()
            .position(|p| p.name == *name || p.id.as_deref() == Some(name.as_str()))
            .or_else(|| pages.iter().position(|p| p.name.eq_ignore_ascii_case(name)))
            .ok_or_else(|| format!("page \"{name}\" not found"))?,
    };
    Ok(&mut pages[idx])
}

fn allocate_id(
    page: &EditablePage,
    requested: Option<&str>,
    prefix: &str,
    counter: &mut usize,
) -> Result<String, String> {
    if let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        if page.index.contains_key(req) {
            return Err(format!("cell id `{req}` already exists"));
        }
        return Ok(req.to_owned());
    }
    loop {
        let cand = format!("{prefix}{}", *counter);
        *counter += 1;
        if !page.index.contains_key(&cand) {
            return Ok(cand);
        }
    }
}

fn resolve_parent(page: &EditablePage, parent: Option<&str>) -> Result<String, String> {
    match parent.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("default") => Ok(page.default_layer_id.clone()),
        Some(pid) => {
            if !page.index.contains_key(pid) {
                return Err(format!("parent `{pid}` does not exist"));
            }
            Ok(pid.to_owned())
        }
    }
}

fn ensure_not_structural(page: &EditablePage, id: &str) -> Result<(), String> {
    if page.root_cell_id.as_deref() == Some(id) || page.default_layer_id == id {
        return Err(format!("cannot modify structural root/layer cell `{id}`"));
    }
    Ok(())
}

fn get_cell_mut<'a>(page: &'a mut EditablePage, id: &str) -> Result<&'a mut CellSlot, String> {
    let Some(&idx) = page.index.get(id) else {
        return Err(format!("cell `{id}` not found"));
    };
    Ok(&mut page.cells[idx])
}

fn collect_targets(id: Option<&str>, ids: Option<&[String]>) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    if let Some(id) = id {
        out.push(id.to_owned());
    }
    if let Some(ids) = ids {
        for i in ids {
            if !out.contains(i) {
                out.push(i.clone());
            }
        }
    }
    if out.is_empty() {
        return Err("provide `id` or `ids`".into());
    }
    Ok(out)
}

fn abs_bounds(page: &EditablePage, id: &str) -> Option<[f64; 4]> {
    let &idx = page.index.get(id)?;
    let cell = &page.cells[idx];
    let [mut x, mut y, width, height] = cell.geom?;
    let mut cur = cell.parent.as_deref();
    for _ in 0..32 {
        let Some(pid) = cur else { break };
        let Some(&pidx) = page.index.get(pid) else { break };
        let parent = &page.cells[pidx];
        if let Some([px, py, _, _]) = parent.geom {
            x += px;
            y += py;
        }
        cur = parent.parent.as_deref();
    }
    Some([x, y, width, height])
}

fn abs_origin(page: &EditablePage, id: &str) -> [f64; 2] {
    let mut x = 0.0;
    let mut y = 0.0;
    let mut cur = Some(id);
    for _ in 0..32 {
        let Some(pid) = cur else { break };
        let Some(&pidx) = page.index.get(pid) else { break };
        let p = &page.cells[pidx];
        if let Some([px, py, _, _]) = p.geom {
            x += px;
            y += py;
        }
        cur = p.parent.as_deref();
    }
    [x, y]
}

fn is_descendant(page: &EditablePage, candidate: &str, ancestor: &str) -> bool {
    let mut cur = Some(candidate);
    for _ in 0..32 {
        let Some(id) = cur else { return false };
        let Some(&idx) = page.index.get(id) else {
            return false;
        };
        let parent = page.cells[idx].parent.as_deref();
        if parent == Some(ancestor) {
            return true;
        }
        cur = parent;
    }
    false
}

/// Collect all cell ids to delete (including recursive descendants and edges whose ends are deleted).
fn collect_deletions(page: &EditablePage, seeds: &[String], cascade: bool) -> Vec<String> {
    let mut doomed: HashSet<String> = seeds.iter().cloned().collect();
    if cascade {
        // Fixed-point loop to find all descendants (typically 1–3 iterations for nested groups)
        loop {
            let before = doomed.len();
            for c in &page.cells {
                if !c.deleted
                    && !doomed.contains(&c.id)
                    && c.parent.as_ref().is_some_and(|p| doomed.contains(p))
                {
                    doomed.insert(c.id.clone());
                }
            }
            if doomed.len() == before {
                break;
            }
        }
        // Delete edges attached to any doomed cell
        for c in &page.cells {
            if !c.deleted
                && c.edge
                && !doomed.contains(&c.id)
                && (c.source.as_ref().is_some_and(|s| doomed.contains(s))
                    || c.target.as_ref().is_some_and(|t| doomed.contains(t)))
            {
                doomed.insert(c.id.clone());
            }
        }
    }
    // Preserve document order for deterministic reporting
    page.cells
        .iter()
        .filter(|c| !c.deleted && doomed.contains(&c.id))
        .map(|c| c.id.clone())
        .collect()
}

/// Lazily materialize an untouched cell from its original XML slice so it can be mutated.
fn ensure_materialized(slot: &mut CellSlot, source: &str) -> Result<(), String> {
    if slot.edited.is_some() {
        return Ok(());
    }
    let range = slot
        .raw
        .clone()
        .ok_or_else(|| format!("cell `{}` has no source XML", slot.id))?;
    let fragment = &source[range];
    let doc = roxmltree::Document::parse(fragment)
        .map_err(|e| format!("failed to parse cell `{}`: {e}", slot.id))?;
    let root = doc.root_element();
    let (wrapper, cell) = match root.tag_name().name() {
        "mxCell" => (None, root),
        "object" | "UserObject" => {
            let c = root
                .children()
                .find(|n| n.has_tag_name("mxCell"))
                .ok_or_else(|| format!("wrapper `{}` missing <mxCell>", slot.id))?;
            (Some(root), c)
        }
        other => return Err(format!("unexpected element <{other}>")),
    };
    let wrapper_tag = wrapper.map(|w| w.tag_name().name().to_owned());
    let wrapper_attrs = wrapper
        .map(|w| {
            w.attributes()
                .map(|a| (a.name().to_owned(), a.value().to_owned()))
                .collect()
        })
        .unwrap_or_default();
    let cell_attrs: Vec<(String, String)> = cell
        .attributes()
        .map(|a| (a.name().to_owned(), a.value().to_owned()))
        .collect();

    let mut geometry = None;
    let mut extra_cell_children = String::new();
    for ch in cell.children().filter(roxmltree::Node::is_element) {
        if ch.has_tag_name("mxGeometry") && geometry.is_none() {
            let mut x = None;
            let mut y = None;
            let mut width = None;
            let mut height = None;
            let mut relative = false;
            let mut extra_attrs = Vec::new();
            for a in ch.attributes() {
                match a.name() {
                    "x" => x = a.value().parse().ok(),
                    "y" => y = a.value().parse().ok(),
                    "width" => width = a.value().parse().ok(),
                    "height" => height = a.value().parse().ok(),
                    "relative" => relative = a.value() == "1",
                    _ => extra_attrs.push((a.name().to_owned(), a.value().to_owned())),
                }
            }
            let raw_inner = inner_xml(fragment, ch);
            geometry = Some(GeometryData {
                x,
                y,
                width,
                height,
                relative,
                extra_attrs,
                points: None,
                raw_inner,
            });
        } else {
            extra_cell_children.push_str(&fragment[ch.range()]);
        }
    }
    let mut extra_wrapper_children = String::new();
    if let Some(w) = wrapper {
        for ch in w.children().filter(roxmltree::Node::is_element) {
            if !ch.has_tag_name("mxCell") {
                extra_wrapper_children.push_str(&fragment[ch.range()]);
            }
        }
    }
    slot.edited = Some(MaterializedCell {
        wrapper_tag,
        wrapper_attrs,
        cell_attrs,
        geometry,
        extra_cell_children,
        extra_wrapper_children,
    });
    Ok(())
}

fn inner_xml(src: &str, node: roxmltree::Node) -> String {
    let slice = &src[node.range()];
    let Some(open_end) = slice.find('>') else {
        return String::new();
    };
    if slice[..=open_end].ends_with("/>") {
        return String::new();
    }
    let Some(close_start) = slice.rfind("</") else {
        return String::new();
    };
    if close_start <= open_end + 1 {
        return String::new();
    }
    slice[open_end + 1..close_start].trim().to_owned()
}

fn get_attr<'a>(attrs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn set_attr(attrs: &mut Vec<(String, String)>, key: &str, val: &str) {
    if let Some((_, existing)) = attrs.iter_mut().find(|(k, _)| k == key) {
        val.clone_into(existing);
    } else {
        attrs.push((key.to_owned(), val.to_owned()));
    }
}

fn remove_attr(attrs: &mut Vec<(String, String)>, key: &str) {
    attrs.retain(|(k, _)| k != key);
}

/// Merge draw.io `;`-delimited style pairs while preserving bare shape flags (`ellipse;`, `swimlane;`, …).
pub fn merge_style(
    current: &str,
    set: Option<&BTreeMap<String, StyleValue>>,
    unset: Option<&[String]>,
) -> String {
    let mut entries: Vec<(String, Option<String>)> = Vec::new();
    for part in current.split(';') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if let Some((k, v)) = part.split_once('=') {
            entries.push((k.trim().to_owned(), Some(v.trim().to_owned())));
        } else {
            entries.push((part.to_owned(), None));
        }
    }
    if let Some(keys) = unset {
        entries.retain(|(k, _)| !keys.iter().any(|u| u == k));
    }
    if let Some(updates) = set {
        for (k, v) in updates {
            let val = v.to_drawio();
            let mapped = if val.is_empty() { None } else { Some(val) };
            if let Some(existing) = entries.iter_mut().find(|(ek, _)| ek == k) {
                existing.1 = mapped;
            } else {
                entries.push((k.clone(), mapped));
            }
        }
    }
    let mut out = String::new();
    for (k, v) in entries {
        out.push_str(&k);
        if let Some(v) = v {
            out.push('=');
            out.push_str(&v);
        }
        out.push(';');
    }
    out
}

fn style_number(style: &str, key: &str) -> Option<f64> {
    style.split(';').find_map(|part| {
        let (k, v) = part.split_once('=')?;
        (k.trim() == key).then(|| v.trim().parse::<f64>().ok())?
    })
}

/// Re-emit the complete `.drawio` XML, copying untouched pages and untouched cells verbatim.
fn emit_xml(source: &str, pages: &[EditablePage], new_pages: &[NewPage], is_mxfile: bool) -> String {
    let mut out = String::with_capacity(source.len() + 256);
    let mut cursor = 0usize;
    for page in pages {
        if !page.dirty {
            out.push_str(&source[cursor..page.page_range.end]);
            cursor = page.page_range.end;
            continue;
        }
        // Copy everything up to `<root>`
        out.push_str(&source[cursor..page.root_range.start]);
        out.push_str(&page.root_open_tag);
        out.push('\n');
        for slot in &page.cells {
            if slot.deleted {
                continue;
            }
            if let Some(mat) = &slot.edited {
                serialize_cell(&mut out, mat);
            } else if let Some(raw) = &slot.raw {
                out.push_str("        ");
                out.push_str(&source[raw.clone()]);
                out.push('\n');
            }
        }
        out.push_str("      </root>");
        cursor = page.root_range.end;
    }
    if !new_pages.is_empty()
        && is_mxfile
        && let Some(close_pos) = source[cursor..].rfind("</mxfile>")
    {
        let split = cursor + close_pos;
        out.push_str(&source[cursor..split]);
        if !out.ends_with('\n') {
            out.push('\n');
        }
        for np in new_pages {
            out.push_str(&np.xml);
        }
        out.push_str(&source[split..]);
        return out;
    }
    out.push_str(&source[cursor..]);
    out
}

fn serialize_cell(out: &mut String, mat: &MaterializedCell) {
    let indent = if mat.wrapper_tag.is_some() {
        "          "
    } else {
        "        "
    };
    if let Some(tag) = &mat.wrapper_tag {
        out.push_str("        <");
        out.push_str(tag);
        write_attrs(out, &mat.wrapper_attrs);
        out.push_str(">\n");
    }
    out.push_str(indent);
    out.push_str("<mxCell");
    write_attrs(out, &mat.cell_attrs);
    let has_children = mat.geometry.is_some() || !mat.extra_cell_children.is_empty();
    if has_children {
        out.push_str(">\n");
        if let Some(g) = &mat.geometry {
            serialize_geometry(out, g, indent);
        }
        if !mat.extra_cell_children.is_empty() {
            out.push_str(indent);
            out.push_str("  ");
            out.push_str(&mat.extra_cell_children);
            out.push('\n');
        }
        out.push_str(indent);
        out.push_str("</mxCell>\n");
    } else {
        out.push_str(" />\n");
    }
    if let Some(tag) = &mat.wrapper_tag {
        if !mat.extra_wrapper_children.is_empty() {
            out.push_str("          ");
            out.push_str(&mat.extra_wrapper_children);
            out.push('\n');
        }
        out.push_str("        </");
        out.push_str(tag);
        out.push_str(">\n");
    }
}

fn serialize_geometry(out: &mut String, g: &GeometryData, cell_indent: &str) {
    out.push_str(cell_indent);
    out.push_str("  <mxGeometry");
    if let Some(x) = g.x {
        let _ = write!(out, " x=\"{}\"", fmt_num(x));
    }
    if let Some(y) = g.y {
        let _ = write!(out, " y=\"{}\"", fmt_num(y));
    }
    if let Some(w) = g.width {
        let _ = write!(out, " width=\"{}\"", fmt_num(w));
    }
    if let Some(h) = g.height {
        let _ = write!(out, " height=\"{}\"", fmt_num(h));
    }
    if g.relative {
        out.push_str(" relative=\"1\"");
    }
    write_attrs(out, &g.extra_attrs);
    if let Some(pts) = &g.points {
        if pts.is_empty() {
            out.push_str(" />\n");
        } else {
            out.push_str(">\n");
            out.push_str(cell_indent);
            out.push_str("    <Array as=\"points\">\n");
            for [px, py] in pts {
                let _ = writeln!(
                    out,
                    "{cell_indent}      <mxPoint x=\"{}\" y=\"{}\" />",
                    fmt_num(*px),
                    fmt_num(*py)
                );
            }
            out.push_str(cell_indent);
            out.push_str("    </Array>\n");
            out.push_str(cell_indent);
            out.push_str("  </mxGeometry>\n");
        }
    } else if g.raw_inner.is_empty() {
        out.push_str(" />\n");
    } else {
        out.push_str(">\n");
        out.push_str(cell_indent);
        out.push_str("    ");
        out.push_str(&g.raw_inner);
        out.push('\n');
        out.push_str(cell_indent);
        out.push_str("  </mxGeometry>\n");
    }
}

fn write_attrs(out: &mut String, attrs: &[(String, String)]) {
    for (k, v) in attrs {
        out.push(' ');
        out.push_str(k);
        out.push_str("=\"");
        push_xml_escaped(out, v);
        out.push('"');
    }
}

fn xml_escape_attr(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    push_xml_escaped(&mut out, s);
    out
}

fn push_xml_escaped(out: &mut String, s: &str) {
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\n' => out.push_str("&#xa;"),
            '\r' => {}
            _ => out.push(c),
        }
    }
}

fn fmt_num(n: f64) -> String {
    if !n.is_finite() {
        return "0".into();
    }
    if (n - n.trunc()).abs() < 1e-6 {
        #[allow(clippy::cast_possible_truncation)]
        let i = n.round() as i64;
        return i.to_string();
    }
    let s = format!("{n:.2}");
    s.trim_end_matches('0').trim_end_matches('.').to_owned()
}

/// Parse an array of JSON edit operations (`ops`).
pub fn parse_ops(val: &Value) -> Result<Vec<EditOp>, String> {
    serde_json::from_value(val.clone()).map_err(|e| format!("invalid ops: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagram::{SAMPLE, parse};
    use serde_json::json;

    #[test]
    fn batch_add_relabel_style_geometry_and_connect() {
        let ops = parse_ops(&json!([
            { "op": "add_vertex", "id": "cache", "label": "Redis & Cache\nLine 2", "x": 400, "y": 40, "w": 120, "h": 60 },
            { "op": "add_edge", "id": "e2", "source": "api", "target": "cache", "label": "GET", "points": [[200, 70], [320, 70]] },
            { "op": "relabel", "id": "db", "label": "PostgreSQL 17" },
            { "op": "style", "ids": ["api", "cache"], "set": { "fillColor": "#dae8fc", "dashed": true }, "unset": ["html"] },
            { "op": "geometry", "id": "api", "dx": 20, "dy": 10, "w": 150 }
        ]))
        .unwrap();

        let outcome = apply(SAMPLE, None, &ops).unwrap();
        let d = parse(&outcome.xml).unwrap();
        assert_eq!(d.problems(), Vec::<String>::new());
        assert_eq!(d.cell(1, "db").unwrap().label, "PostgreSQL 17");
        // Wrapper custom attribute `owner="team-a"` on `<object id="db">` is preserved!
        assert!(outcome.xml.contains(r#"owner="team-a""#), "{}", outcome.xml);
        assert!(d.cell(1, "cache").unwrap().label.contains("Redis & Cache"));
        assert_eq!(d.cell(1, "e2").unwrap().target.as_deref(), Some("cache"));
        assert!(outcome.xml.contains("<Array as=\"points\">"));
        let api = d.cell(1, "api").unwrap();
        assert_eq!(api.geometry, Some([60.0, 50.0, 150.0, 60.0]));
        let api_style = api.style.as_deref().unwrap();
        assert!(api_style.contains("fillColor=#dae8fc") && api_style.contains("dashed=1"));
        assert!(!api_style.contains("html="));
    }

    #[test]
    fn group_ungroup_reparent_and_align_preserve_geometry_and_z_order() {
        let ops = parse_ops(&json!([
            { "op": "group", "id": "backend", "ids": ["api", "db"], "label": "Backend", "padding": 20 }
        ]))
        .unwrap();
        let grouped = apply(SAMPLE, None, &ops).unwrap();
        let d = parse(&grouped.xml).unwrap();
        assert_eq!(d.problems(), Vec::<String>::new());

        // Group must appear BEFORE its children in <root> (draw.io z-order)
        let g_pos = d.pages[0].cells.iter().position(|c| c.id == "backend").unwrap();
        let api_pos = d.pages[0].cells.iter().position(|c| c.id == "api").unwrap();
        assert!(g_pos < api_pos, "container must precede children");

        // Absolute positions of api (40, 40) and db (240, 40) are preserved!
        assert_eq!(d.pages[0].abs_bounds("api"), Some([40.0, 40.0, 120.0, 60.0]));
        assert_eq!(d.pages[0].abs_bounds("db"), Some([240.0, 40.0, 60.0, 80.0]));
        // Internal edge e1 moved into group too
        assert_eq!(d.cell(1, "e1").unwrap().parent.as_deref(), Some("backend"));

        // Align and distribute inside group
        let align_ops = parse_ops(&json!([
            { "op": "align", "ids": ["api", "db"], "axis": "top", "distribute": "horizontal", "gap": 50 }
        ]))
        .unwrap();
        let aligned = apply(&grouped.xml, None, &align_ops).unwrap();
        let d2 = parse(&aligned.xml).unwrap();
        assert_eq!(d2.pages[0].abs_bounds("api"), Some([40.0, 40.0, 120.0, 60.0]));
        assert_eq!(d2.pages[0].abs_bounds("db"), Some([210.0, 40.0, 60.0, 80.0]));

        // Ungroup restores parent="1" while keeping exact visual positions
        let un_ops = parse_ops(&json!([{ "op": "ungroup", "id": "backend" }])).unwrap();
        let ungrouped = apply(&aligned.xml, None, &un_ops).unwrap();
        let d3 = parse(&ungrouped.xml).unwrap();
        assert_eq!(d3.problems(), Vec::<String>::new());
        assert!(d3.cell(1, "backend").is_none());
        assert_eq!(d3.cell(1, "api").unwrap().parent.as_deref(), Some("1"));
        assert_eq!(d3.pages[0].abs_bounds("api"), Some([40.0, 40.0, 120.0, 60.0]));
        assert_eq!(d3.pages[0].abs_bounds("db"), Some([210.0, 40.0, 60.0, 80.0]));
    }

    #[test]
    fn cascading_delete_removes_children_and_connected_edges() {
        let arch = include_str!("../../examples/architecture.drawio");
        let ops = parse_ops(&json!([{ "op": "delete", "ids": ["cluster"] }])).unwrap();
        let out = apply(arch, None, &ops).unwrap();
        let d = parse(&out.xml).unwrap();
        assert_eq!(d.problems(), Vec::<String>::new());
        assert!(d.cell(1, "cluster").is_none());
        assert!(d.cell(1, "gateway").is_none());
        assert!(d.cell(1, "orders").is_none());
        assert!(d.cell(1, "e-cdn-gw").is_none());
        assert!(d.cell(1, "e-orders-db").is_none());
        // Unrelated shapes and page 2 survive intact
        assert!(d.cell(1, "db").is_some());
        assert!(d.cell(2, "cart").is_some());
    }

    #[test]
    fn multi_page_default_layer_and_add_page_work() {
        let arch = include_str!("../../examples/architecture.drawio");
        // Page 2 uses layer id "c1" (not "1")!
        let ops = parse_ops(&json!([
            { "op": "add_vertex", "page": "Checkout flow", "id": "done", "label": "Done", "x": 600, "y": 105 },
            { "op": "add_edge", "page": 2, "source": "confirm", "target": "done" },
            { "op": "add_page", "name": "Deployment" }
        ]))
        .unwrap();
        let out = apply(arch, None, &ops).unwrap();
        let d = parse(&out.xml).unwrap();
        assert_eq!(d.problems(), Vec::<String>::new());
        assert_eq!(d.cell(2, "done").unwrap().parent.as_deref(), Some("c1"));
        assert_eq!(d.pages.len(), 3);
        assert_eq!(d.pages[2].name, "Deployment");
    }

    #[test]
    fn rejects_cycles_and_structural_deletions() {
        assert!(
            apply(
                SAMPLE,
                None,
                &parse_ops(&json!([{ "op": "delete", "ids": ["1"] }])).unwrap()
            )
            .is_err()
        );
        assert!(
            apply(
                SAMPLE,
                None,
                &parse_ops(&json!([{ "op": "reparent", "id": "api", "parent": "api" }])).unwrap()
            )
            .is_err()
        );
    }
}

#[cfg(test)]
mod properties {
    use super::*;
    use crate::diagram::{SAMPLE, parse};
    use proptest::prelude::*;
    use serde_json::json;

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(100))]

        /// Arbitrary Unicode/XML-special labels round-trip cleanly without breaking XML.
        #[test]
        fn arbitrary_labels_produce_valid_xml(label in "[^\u{0}-\u{8}\u{b}\u{c}\u{e}-\u{1f}\u{fffe}\u{ffff}]{0,60}") {
            let ops = parse_ops(&json!([
                { "op": "relabel", "id": "api", "label": label },
                { "op": "relabel", "id": "db", "label": label },
                { "op": "add_vertex", "label": label, "x": 10, "y": 20 }
            ])).unwrap();
            let outcome = apply(SAMPLE, None, &ops).unwrap();
            let parsed = parse(&outcome.xml).unwrap();
            prop_assert!(parsed.problems().is_empty());
        }
    }
}
