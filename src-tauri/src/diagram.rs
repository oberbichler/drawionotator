//! Reading draw.io files: pages, cells and their line numbers in the source,
//! (de)compression of pages and a validation that plays the role of a
//! compiler — the agent learns about broken XML or dangling references right
//! after its edit.
//!
//! File format: `<mxfile>` with one `<diagram>` per page. A page holds either
//! an inline `<mxGraphModel>` or its compressed form as text
//! (`base64(deflateRaw(encodeURIComponent(xml)))`). A bare `<mxGraphModel>`
//! root (old `.xml` exports) is a single page.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::io::Read as _;

use base64::Engine as _;
use serde::Serialize;

/// One cell (`mxCell`, possibly wrapped in `<object>`/`<UserObject>`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cell {
    pub id: String,
    pub parent: Option<String>,
    /// Label as plain text (HTML labels are stripped).
    pub label: String,
    pub style: Option<String>,
    pub vertex: bool,
    pub edge: bool,
    pub source: Option<String>,
    pub target: Option<String>,
    /// Bounds `[x, y, width, height]` relative to `parent`, when present on `<mxGeometry>`.
    pub geometry: Option<[f64; 4]>,
    /// 1-based line of the cell in the file (`None` for compressed pages).
    pub line: Option<u32>,
}

/// One page (`<diagram>`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub id: Option<String>,
    pub name: String,
    /// Stored compressed: the agent cannot edit it as XML.
    pub compressed: bool,
    pub cells: Vec<Cell>,
    /// Cell id → first index in `cells`, for O(1) lookups.
    #[serde(skip)]
    cell_index: HashMap<String, usize>,
}

impl Page {
    fn new(id: Option<String>, name: String, compressed: bool, cells: Vec<Cell>) -> Self {
        let mut cell_index = HashMap::with_capacity(cells.len());
        for (i, c) in cells.iter().enumerate() {
            cell_index.entry(c.id.clone()).or_insert(i);
        }
        Self {
            id,
            name,
            compressed,
            cells,
            cell_index,
        }
    }

    /// Cell with `id` on this page, in O(1).
    pub fn cell(&self, id: &str) -> Option<&Cell> {
        self.cell_index.get(id).and_then(|&i| self.cells.get(i))
    }

    /// Default drawing layer id on this page (the first child of the root cell, e.g. `"1"` or `"c1"`).
    pub fn default_layer_id(&self) -> Option<&str> {
        let root_id = self
            .cells
            .iter()
            .find(|c| c.parent.is_none())
            .map(|c| c.id.as_str())?;
        self.cells
            .iter()
            .find(|c| c.parent.as_deref() == Some(root_id))
            .map(|c| c.id.as_str())
    }

    /// Absolute bounds `[x, y, w, h]` of cell `id`, summing ancestor container offsets.
    pub fn abs_bounds(&self, id: &str) -> Option<[f64; 4]> {
        let cell = self.cell(id)?;
        let [mut x, mut y, width, height] = cell.geometry?;
        let mut cur = cell.parent.as_deref();
        for _ in 0..32 {
            let Some(pid) = cur else { break };
            let Some(parent) = self.cell(pid) else { break };
            if let Some([px, py, _, _]) = parent.geometry {
                x += px;
                y += py;
            }
            cur = parent.parent.as_deref();
        }
        Some([x, y, width, height])
    }
}

/// A parsed `.drawio` file.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Diagram {
    pub pages: Vec<Page>,
}

impl Diagram {
    pub fn compressed(&self) -> bool {
        self.pages.iter().any(|p| p.compressed)
    }

    /// Cell `id` on the 1-based page `page`.
    pub fn cell(&self, page: u32, id: &str) -> Option<&Cell> {
        let page = self.pages.get(usize::try_from(page).ok()?.checked_sub(1)?)?;
        page.cell_index.get(id).and_then(|&i| page.cells.get(i))
    }

    /// Whether any page contains a cell with `id`.
    pub fn contains_cell(&self, id: &str) -> bool {
        self.pages.iter().any(|p| p.cell_index.contains_key(id))
    }

    pub fn page_names(&self) -> Vec<String> {
        self.pages.iter().map(|p| p.name.clone()).collect()
    }

    /// Structural problems, one line each (empty = fine).
    pub fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        for (i, page) in self.pages.iter().enumerate() {
            let at = |c: &Cell| c.line.map_or_else(String::new, |l| format!(" (line {l})"));
            let where_ = format!("page {} \"{}\"", i + 1, page.name);
            let mut ids = HashSet::with_capacity(page.cells.len());
            for c in &page.cells {
                if !ids.insert(c.id.as_str()) {
                    out.push(format!("{where_}: duplicate cell id `{}`{}", c.id, at(c)));
                }
            }
            for c in &page.cells {
                for (what, r) in [
                    ("parent", &c.parent),
                    ("source", &c.source),
                    ("target", &c.target),
                ] {
                    if let Some(r) = r
                        && !ids.contains(r.as_str())
                    {
                        out.push(format!(
                            "{where_}: cell `{}`{} has {what} `{r}`, which does not exist",
                            c.id,
                            at(c)
                        ));
                    }
                }
                if c.vertex && c.edge {
                    out.push(format!(
                        "{where_}: cell `{}`{} is both vertex and edge",
                        c.id,
                        at(c)
                    ));
                }
            }
            if !page.cells.is_empty() && !page.cells.iter().any(|c| c.parent.is_none()) {
                out.push(format!(
                    "{where_}: no root cell (a cell without parent, usually id \"0\")"
                ));
            }
        }
        out
    }
}

/// Parse a draw.io file. `Err` for XML that draw.io cannot load.
pub fn parse(xml: &str) -> Result<Diagram, String> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| format!("invalid XML: {e}"))?;
    let root = doc.root_element();
    let mut pages = Vec::new();
    match root.tag_name().name() {
        "mxfile" => {
            for (i, d) in root.children().filter(|n| n.has_tag_name("diagram")).enumerate() {
                let name = d
                    .attribute("name")
                    .map_or_else(|| format!("Page-{}", i + 1), str::to_owned);
                let id = d.attribute("id").map(str::to_owned);
                let page = if let Some(model) = d.children().find(|n| n.has_tag_name("mxGraphModel")) {
                    Page::new(id, name, false, cells(&doc, model, true)?)
                } else {
                    // only text nodes: an XML comment inside <diagram> is not page data
                    let text: String = d
                        .children()
                        .filter(roxmltree::Node::is_text)
                        .filter_map(|n| n.text())
                        .collect();
                    let text = text.trim();
                    let page_cells = if text.is_empty() {
                        Vec::new()
                    } else {
                        let inner = decompress(text)
                            .map_err(|e| format!("page {} \"{name}\": cannot decompress: {e}", i + 1))?;
                        let inner_doc = roxmltree::Document::parse(&inner)
                            .map_err(|e| format!("page {} \"{name}\": invalid XML: {e}", i + 1))?;
                        cells(&inner_doc, inner_doc.root_element(), false)?
                    };
                    Page::new(id, name, !text.is_empty(), page_cells)
                };
                pages.push(page);
            }
            if pages.is_empty() {
                return Err("<mxfile> contains no <diagram> page".into());
            }
        }
        "mxGraphModel" => pages.push(Page::new(None, "Page-1".into(), false, cells(&doc, root, true)?)),
        other => return Err(format!("not a draw.io file: root element is <{other}>")),
    }
    Ok(Diagram { pages })
}

/// Cells of an `<mxGraphModel>` (or its `<root>`).
///
/// Line numbers are computed in a single forward scan (O(n) total) instead of calling
/// `doc.text_pos_at` per cell (which rescans from byte 0 on every call, O(n²)).
fn cells(doc: &roxmltree::Document, model: roxmltree::Node, with_lines: bool) -> Result<Vec<Cell>, String> {
    let root = if model.has_tag_name("root") {
        model
    } else {
        model
            .children()
            .find(|n| n.has_tag_name("root"))
            .ok_or("<mxGraphModel> has no <root>")?
    };
    let bytes = doc.input_text().as_bytes();
    let mut scan_pos = 0usize;
    let mut line_no = 1u32;
    let mut line_at = |offset: usize| -> u32 {
        let end = offset.min(bytes.len());
        if end < scan_pos {
            return doc.text_pos_at(offset).row;
        }
        let mut i = scan_pos;
        while i < end {
            match bytes[i] {
                b'\n' => line_no += 1,
                b'\r' if bytes.get(i + 1) != Some(&b'\n') => line_no += 1,
                _ => {}
            }
            i += 1;
        }
        scan_pos = end;
        line_no
    };

    let mut out = Vec::new();
    for node in root.children().filter(roxmltree::Node::is_element) {
        // <object id label …><mxCell …/></object> carries id and label outside
        let (wrapper, cell) = match node.tag_name().name() {
            "mxCell" => (None, node),
            "object" | "UserObject" => match node.children().find(|n| n.has_tag_name("mxCell")) {
                Some(cell) => (Some(node), cell),
                None => continue,
            },
            _ => continue,
        };
        let attr = |name: &str| {
            wrapper
                .and_then(|w| w.attribute(name))
                .or_else(|| cell.attribute(name))
                .map(str::to_owned)
        };
        let id = attr("id").ok_or_else(|| {
            let row = if with_lines {
                line_at(node.range().start)
            } else {
                doc.text_pos_at(node.range().start).row
            };
            format!("cell without id (line {row})")
        })?;
        let raw_label = wrapper
            .and_then(|w| w.attribute("label"))
            .or_else(|| cell.attribute("value"))
            .unwrap_or_default();
        let geometry = cell
            .children()
            .find(|n| n.has_tag_name("mxGeometry"))
            .and_then(|g| {
                if g.attribute("relative") == Some("1") {
                    return None;
                }
                let f = |a: &str| g.attribute(a).and_then(|v| v.parse::<f64>().ok());
                let (w, h) = (f("width")?, f("height")?);
                Some([f("x").unwrap_or(0.0), f("y").unwrap_or(0.0), w, h])
            });
        out.push(Cell {
            id,
            parent: cell.attribute("parent").map(str::to_owned),
            label: plain_label(raw_label),
            style: cell.attribute("style").map(str::to_owned),
            vertex: cell.attribute("vertex") == Some("1"),
            edge: cell.attribute("edge") == Some("1"),
            source: cell.attribute("source").map(str::to_owned),
            target: cell.attribute("target").map(str::to_owned),
            geometry,
            line: with_lines.then(|| line_at(node.range().start)),
        });
    }
    Ok(out)
}

/// HTML label → plain text (`<br>` and block ends become line breaks).
pub fn plain_label(html: &str) -> String {
    if !html.contains('<') && !html.contains('&') {
        return html.trim().to_owned();
    }
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find('<') {
        out.push_str(&rest[..start]);
        let Some(end) = rest[start..].find('>') else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        };
        let tag = rest[start + 1..start + end].trim();
        let is_br = tag
            .as_bytes()
            .get(..2)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"br"));
        if is_br
            || tag.eq_ignore_ascii_case("/div")
            || tag.eq_ignore_ascii_case("/p")
            || tag.eq_ignore_ascii_case("/li")
        {
            out.push('\n');
        }
        rest = &rest[start + end + 1..];
    }
    out.push_str(rest);
    if out.contains('&') {
        out = out
            .replace("&nbsp;", " ")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&amp;", "&");
    }
    if !out.contains('\n') {
        return out.trim().to_owned();
    }
    let mut cleaned = String::with_capacity(out.len());
    for line in out.lines().map(str::trim).filter(|l| !l.is_empty()) {
        if !cleaned.is_empty() {
            cleaned.push('\n');
        }
        cleaned.push_str(line);
    }
    cleaned
}

/// Largest decompressed page accepted.
const MAX_PAGE_BYTES: u64 = 64 << 20;

/// Decode a compressed page: base64 → raw inflate → URI decode.
pub fn decompress(text: &str) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(|e| format!("base64: {e}"))?;
    let mut inflated = String::new();
    // a page is a few hundred KB at most; refuse to inflate a "zip bomb"
    let read = flate2::read::DeflateDecoder::new(&bytes[..])
        .take(MAX_PAGE_BYTES + 1)
        .read_to_string(&mut inflated)
        .map_err(|e| format!("inflate: {e}"))?;
    if read as u64 > MAX_PAGE_BYTES {
        return Err(format!("page larger than {} MB", MAX_PAGE_BYTES >> 20));
    }
    uri_decode(&inflated)
}

/// `decodeURIComponent`.
fn uri_decode(s: &str) -> Result<String, String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3).ok_or("truncated escape")?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| format!("bad escape %{hex}"))?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|e| e.to_string())
}

/// Rewrite a file so that every compressed page is stored as plain XML
/// (what draw.io writes with "Compressed" switched off). `None` if nothing
/// was compressed.
pub fn uncompress_file(xml: &str) -> Result<Option<String>, String> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| format!("invalid XML: {e}"))?;
    let mut edits: Vec<(std::ops::Range<usize>, String)> = Vec::new();
    for d in doc
        .root_element()
        .children()
        .filter(|n| n.has_tag_name("diagram"))
    {
        if d.children().any(|n| n.has_tag_name("mxGraphModel")) {
            continue;
        }
        let text_nodes: Vec<_> = d.children().filter(roxmltree::Node::is_text).collect();
        let text: String = text_nodes.iter().filter_map(roxmltree::Node::text).collect();
        if text.trim().is_empty() {
            continue;
        }
        let inner = decompress(&text)?;
        let (Some(first), Some(last)) = (text_nodes.first(), text_nodes.last()) else {
            continue;
        };
        edits.push((first.range().start..last.range().end, pretty_model(&inner)));
    }
    if edits.is_empty() {
        return Ok(None);
    }
    let mut out = xml.to_owned();
    for (range, replacement) in edits.into_iter().rev() {
        out.replace_range(range, &replacement);
    }
    Ok(Some(out))
}

/// One element per line, so edits and line numbers stay readable. Splits
/// only between tags: `>` inside attribute values (legal in XML) and the
/// values' whitespace are kept exactly.
fn pretty_model(xml: &str) -> String {
    let mut out = String::from("\n    ");
    let mut depth = 0usize;
    let mut first = true;
    for token in xml_tokens(xml) {
        let token = if token.starts_with('<') {
            token
        } else {
            token.trim()
        };
        if token.is_empty() {
            continue;
        }
        let closing = token.starts_with("</");
        let self_closing = token.ends_with("/>");
        let opening = token.starts_with('<')
            && !closing
            && !self_closing
            && !token.starts_with("<?")
            && !token.starts_with("<!");
        if closing {
            depth = depth.saturating_sub(1);
        }
        if !first {
            out.push('\n');
            out.push_str(&"  ".repeat(depth + 2));
        }
        first = false;
        out.push_str(token);
        if opening {
            depth += 1;
        }
    }
    let _ = write!(out, "\n  ");
    out
}

/// Split XML into tags (`<…>`, aware of quoted attribute values) and the text between them.
fn xml_tokens(xml: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut start = 0;
    let mut in_tag = false;
    let mut quote: Option<char> = None;
    for (i, c) in xml.char_indices() {
        match (in_tag, quote, c) {
            (false, _, '<') => {
                tokens.push(&xml[start..i]);
                start = i;
                in_tag = true;
            }
            (true, None, '"' | '\'') => quote = Some(c),
            (true, Some(q), _) if c == q => quote = None,
            (true, None, '>') => {
                tokens.push(&xml[start..=i]);
                start = i + 1;
                in_tag = false;
            }
            _ => {}
        }
    }
    tokens.push(&xml[start..]);
    tokens
}

#[cfg(test)]
pub(crate) const SAMPLE: &str = r#"<mxfile host="drawionotator">
  <diagram id="p1" name="Overview">
    <mxGraphModel dx="800" dy="600">
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <mxCell id="api" value="API &lt;b&gt;Gateway&lt;/b&gt;" style="rounded=1;html=1;" vertex="1" parent="1">
          <mxGeometry x="40" y="40" width="120" height="60" as="geometry" />
        </mxCell>
        <object id="db" label="Postgres" owner="team-a">
          <mxCell style="shape=cylinder3;" vertex="1" parent="1">
            <mxGeometry x="240" y="40" width="60" height="80" as="geometry" />
          </mxCell>
        </object>
        <mxCell id="e1" value="SQL" edge="1" parent="1" source="api" target="db">
          <mxGeometry relative="1" as="geometry" />
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
"#;

#[cfg(test)]
mod tests {
    use super::*;

    /// draw.io's compression, for tests.
    fn compress(xml: &str) -> String {
        use std::io::Write as _;
        let encoded: String = xml
            .bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                    (b as char).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect();
        let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(encoded.as_bytes()).unwrap();
        base64::engine::general_purpose::STANDARD.encode(enc.finish().unwrap())
    }

    #[test]
    fn parses_pages_cells_labels_and_lines() {
        let d = parse(SAMPLE).unwrap();
        assert_eq!(d.page_names(), ["Overview"]);
        let api = d.cell(1, "api").unwrap();
        assert_eq!(api.label, "API Gateway");
        assert!(api.vertex && !api.edge);
        assert_eq!(api.line, Some(7));
        let db = d.cell(1, "db").unwrap();
        assert_eq!(db.label, "Postgres");
        assert_eq!(db.line, Some(10));
        let e = d.cell(1, "e1").unwrap();
        assert_eq!(
            (e.source.as_deref(), e.target.as_deref()),
            (Some("api"), Some("db"))
        );
        assert!(d.problems().is_empty(), "{:?}", d.problems());
        assert!(d.cell(2, "api").is_none());
        assert!(d.cell(0, "api").is_none());
    }

    #[test]
    fn reports_broken_files() {
        assert!(parse("<mxfile><diagram>").unwrap_err().contains("invalid XML"));
        assert!(parse("<svg/>").unwrap_err().contains("not a draw.io file"));
        assert!(parse("<mxfile/>").unwrap_err().contains("no <diagram>"));
        let broken = SAMPLE.replace(r#"target="db""#, r#"target="nope""#).replace(
            r#"<mxCell id="e1""#,
            r#"<mxCell id="api" value="x" vertex="1" parent="1"/><mxCell id="e1""#,
        );
        let problems = parse(&broken).unwrap().problems();
        assert_eq!(problems.len(), 2, "{problems:?}");
        assert!(problems[0].contains("duplicate cell id `api`"));
        assert!(problems[1].contains("target `nope`"));
    }

    #[test]
    fn strips_html_labels() {
        assert_eq!(plain_label("a<br>b&nbsp;c"), "a\nb c");
        assert_eq!(plain_label("<div>x</div><div>y &amp; z</div>"), "x\ny & z");
        assert_eq!(plain_label("  plain "), "plain");
    }

    #[test]
    fn reads_and_uncompresses_compressed_pages() {
        let model = r#"<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="Ä &amp; ö" vertex="1" parent="1"><mxGeometry x="1" y="2" width="3" height="4" as="geometry"/></mxCell></root></mxGraphModel>"#;
        let file = format!(
            "<mxfile>\n  <diagram id=\"x\" name=\"Zipped\">{}</diagram>\n</mxfile>\n",
            compress(model)
        );
        let d = parse(&file).unwrap();
        assert!(d.compressed());
        assert_eq!(d.cell(1, "a").unwrap().label, "Ä & ö");
        assert_eq!(d.cell(1, "a").unwrap().line, None);

        let plain = uncompress_file(&file).unwrap().unwrap();
        let d2 = parse(&plain).unwrap();
        assert!(!d2.compressed());
        assert_eq!(d2.page_names(), ["Zipped"]);
        assert_eq!(d2.cell(1, "a").unwrap().label, "Ä & ö");
        assert!(d2.cell(1, "a").unwrap().line.is_some());
        assert!(uncompress_file(&plain).unwrap().is_none(), "nothing left to do");
    }

    /// Regression: `>` in attribute values was taken for the end of a tag.
    #[test]
    fn uncompress_keeps_attribute_values_exactly() {
        let model = r#"<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="A  ->  B" style="x=1;" vertex="1" parent="1"><mxGeometry as="geometry"/></mxCell></root></mxGraphModel>"#;
        let file = format!(
            "<mxfile><diagram name=\"P\"><!-- note -->{}</diagram></mxfile>",
            compress(model)
        );
        assert_eq!(parse(&file).unwrap().cell(1, "a").unwrap().label, "A  ->  B");
        let plain = uncompress_file(&file).unwrap().unwrap();
        assert_eq!(parse(&plain).unwrap().cell(1, "a").unwrap().label, "A  ->  B");
        assert!(plain.contains(r#"value="A  ->  B""#), "{plain}");
    }

    #[test]
    fn refuses_decompression_bombs() {
        use std::io::Write as _;
        let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::best());
        let zeros = vec![b'a'; 1 << 20];
        for _ in 0..70 {
            enc.write_all(&zeros).unwrap();
        }
        let bomb = base64::engine::general_purpose::STANDARD.encode(enc.finish().unwrap());
        assert!(decompress(&bomb).unwrap_err().contains("larger than"));
    }

    /// The shipped examples (used by the demo and the UI tests) are valid.
    #[test]
    fn examples_are_valid() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples");
        let mut n = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|e| e == "drawio") {
                let d = parse(&std::fs::read_to_string(&path).unwrap()).unwrap();
                assert!(d.problems().is_empty(), "{}: {:?}", path.display(), d.problems());
                n += 1;
            }
        }
        assert!(n >= 2);
    }

    #[test]
    fn bare_graph_model_is_one_page() {
        let d = parse(r#"<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>"#).unwrap();
        assert_eq!(d.pages.len(), 1);
        assert_eq!(d.pages[0].cells.len(), 1);
    }
}

#[cfg(test)]
mod properties {
    use super::*;
    use proptest::prelude::*;

    /// draw.io's page compression, for building test inputs.
    fn compress(xml: &str) -> String {
        use std::io::Write as _;
        let encoded: String = xml
            .bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                    (b as char).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect();
        let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(encoded.as_bytes()).unwrap();
        base64::engine::general_purpose::STANDARD.encode(enc.finish().unwrap())
    }

    fn xml_escape(s: &str) -> String {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(300))]

        /// Agents write anything into the file: parsing must never panic.
        #[test]
        fn parsing_never_panics(s in ".{0,400}") {
            let _ = parse(&s);
            let _ = uncompress_file(&s);
            let _ = decompress(&s);
        }

        /// Mutated real files (cut off, bytes replaced) never panic either.
        #[test]
        fn mutated_files_never_panic(cut in 0usize..2000, at in 0usize..2000, byte in any::<char>()) {
            let mut s: String = SAMPLE.chars().take(cut).collect();
            let i = s.char_indices().nth(at.min(s.chars().count())).map_or(s.len(), |(i, _)| i);
            s.insert(i, byte);
            if let Ok(d) = parse(&s) {
                let _ = d.problems();
            }
        }

        /// Uncompressing keeps every label (any Unicode, markup characters, newlines).
        #[test]
        fn uncompress_round_trips_labels(labels in prop::collection::vec("[^\u{0}-\u{8}\u{b}\u{c}\u{e}-\u{1f}\u{fffe}\u{ffff}]{0,30}", 1..6)) {
            let mut cells = String::new();
            for (i, l) in labels.iter().enumerate() {
                let _ = write!(cells, r#"<mxCell id="v{i}" value="{}" vertex="1" parent="1"/>"#, xml_escape(l));
            }
            let model = format!(r#"<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>{cells}</root></mxGraphModel>"#);
            let file = format!("<mxfile><diagram id=\"p\" name=\"P\">{}</diagram></mxfile>", compress(&model));
            let plain = uncompress_file(&file).unwrap().unwrap();
            let before = parse(&file).unwrap();
            let after = parse(&plain).unwrap();
            prop_assert!(!after.compressed());
            for (i, _) in labels.iter().enumerate() {
                let id = format!("v{i}");
                prop_assert_eq!(&before.cell(1, &id).unwrap().label, &after.cell(1, &id).unwrap().label);
            }
            prop_assert!(after.problems().is_empty());
        }

        /// Line numbers always point at the cell's own element.
        #[test]
        fn line_numbers_point_at_the_cell(blank_lines in prop::collection::vec(0usize..4, 3)) {
            let pad = |n: usize| "\n".repeat(n);
            let file = format!(
                "<mxfile><diagram name=\"P\"><mxGraphModel><root>{}<mxCell id=\"0\"/>{}<mxCell id=\"1\" parent=\"0\"/>{}<mxCell id=\"x\" vertex=\"1\" parent=\"1\"/></root></mxGraphModel></diagram></mxfile>",
                pad(blank_lines[0]), pad(blank_lines[1]), pad(blank_lines[2])
            );
            let d = parse(&file).unwrap();
            let line = d.cell(1, "x").unwrap().line.unwrap() as usize;
            prop_assert!(file.lines().nth(line - 1).unwrap().contains("id=\"x\""));
        }
    }
}
