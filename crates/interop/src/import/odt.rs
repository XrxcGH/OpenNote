//! Importing OpenDocument text files (`.odt`), the format of LibreOffice and many other word processors.
//!
//! An `.odt` file is a ZIP archive with `content.xml` (the text), `styles.xml`, `meta.xml` (title, dates, and
//! keywords), and a `Pictures` folder. This reader takes headings, paragraphs, bold, italic, underline,
//! strikethrough, super and subscripts, colors, highlights, links, lists, tables, code paragraphs, and pictures.
//! One file becomes one page.

use std::collections::HashMap;
use std::io::{Read, Seek};
use std::path::Path;

use super::files::{Converted, ConvertedPage};
use super::odt_props::{Faces, Props};
use super::pictures;
use super::sheet::MAX_TABLE_CELLS;
use super::xmltree::{Element, Node};
use super::zipxml::{first_text, ElementExt, Parts};
use crate::dates::parse_date;
use crate::dest::{self, ImportLink};
use crate::doc::{plain_text, push_text, Block, Inline, Item, Marks};
use crate::error::{InteropError, Result};
use crate::page_builder::PageBuilder;
use crate::report::PageReport;
use crate::sink::ImportEnv;

/// The most columns a repeated cell may add, and the most rows a repeated row may add. A spreadsheet pasted into a
/// text document can repeat a cell a million times.
const MAX_REPEAT: usize = 64;

/// Reads one `.odt` file into a page.
pub(super) fn convert(path: &Path, env: &ImportEnv<'_>) -> Result<Converted> {
    let mut parts = Parts::open(path)?;
    let stem = path
        .file_stem()
        .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    convert_parts(&mut parts, &stem, env)
}

/// Reads an opened file. `name` stands in for a title the file does not give.
pub(super) fn convert_parts<R: Read + Seek>(
    parts: &mut Parts<R>,
    name: &str,
    env: &ImportEnv<'_>,
) -> Result<Converted> {
    let content = parts.xml("content.xml")?.ok_or_else(|| {
        InteropError::format(name, "it is not an OpenDocument text file: the file has no content.xml")
    })?;
    let mut styles = Styles::default();
    styles.read(&content);
    if let Some(named) = parts.xml("styles.xml")? {
        styles.read(&named);
    }
    let meta = parts.xml("meta.xml")?;
    let mut walker = Walker {
        styles: &styles,
        stats: Stats::default(),
        first_title: None,
    };
    let mut blocks = Vec::new();
    let Some(text) = content.first("office:body").and_then(|b| b.first("office:text")) else {
        return Err(unreadable(parts, name));
    };
    walker.blocks(text, &mut blocks);
    let now = env.clock.now();
    let (title, created, modified, keywords) = properties(meta.as_ref());
    let title = title.or(walker.first_title.take()).unwrap_or_else(|| name.to_owned());
    let created = created.unwrap_or(now);
    let modified = modified.unwrap_or(created).max(created);
    let mut builder = PageBuilder::new(env, &title, created, modified);
    builder.set_tags(keywords);
    let (placed, lost) = pictures::place(&mut blocks, &mut builder, "odt:", &mut |path| parts.bytes(path));
    let tables = blocks.iter().filter(|b| matches!(b, Block::Table { .. })).count();
    builder.push_blocks(blocks);
    let mut report = PageReport {
        title: title.clone(),
        source: name.to_owned(),
        entries: Vec::new(),
    };
    report.came_over("text and formatting");
    report.came_over_count(tables, "table", "tables");
    report.came_over_count(placed, "image", "images");
    let stats = &walker.stats;
    report.skipped_count(
        lost,
        ("image that could not be read", "images that could not be read"),
        "Its data is missing, damaged, past the size limit, or in a format that screens cannot show.",
    );
    report.simplified_count(
        stats.nested_tables,
        ("table inside a table", "tables inside tables"),
        "Each became a line of text in its cell.",
    );
    report.simplified_count(
        stats.cell_lists,
        (
            "list in a table cell or text box",
            "lists in table cells and text boxes",
        ),
        "Each item became a line of text with its number or bullet.",
    );
    report.simplified_count(
        stats.text_boxes,
        ("text box", "text boxes"),
        "Each became ordinary paragraphs after its place in the text.",
    );
    report.skipped_count(
        stats.notes,
        ("footnote or endnote", "footnotes and endnotes"),
        "The footnote and endnote text is not imported.",
    );
    report.skipped_count(
        stats.deletions,
        ("tracked deletion", "tracked deletions"),
        "The page has the text as it is with the changes accepted.",
    );
    report.skipped_count(
        stats.comments,
        ("comment", "comments"),
        "Comments in OpenDocument files are not imported.",
    );
    report.skipped_count(
        stats.drawings,
        ("drawing, chart, or object", "drawings, charts, and objects"),
        "OpenNote reads pictures only.",
    );
    Ok(Converted {
        pages: vec![ConvertedPage {
            section: None,
            page: builder.finish()?,
            report,
        }],
        general: Vec::new(),
    })
}

/// Why a file has no text to read: a password makes its parts unreadable, and the manifest says so.
fn unreadable<R: Read + Seek>(parts: &mut Parts<R>, name: &str) -> InteropError {
    let manifest = parts.xml("META-INF/manifest.xml").ok().flatten();
    let locked = manifest.is_some_and(|m| {
        m.elements("manifest:file-entry")
            .any(|f| f.first("manifest:encryption-data").is_some())
    });
    if locked {
        InteropError::unsupported(
            name,
            "It has a password. Open it, save it without the password, and import that file.",
        )
    } else {
        InteropError::format(name, "it is not an OpenDocument text file: it has no text")
    }
}

/// The title, dates, and keywords of `meta.xml`.
fn properties(
    meta: Option<&Element>,
) -> (
    Option<String>,
    Option<opennote_core::Timestamp>,
    Option<opennote_core::Timestamp>,
    Vec<String>,
) {
    let Some(root) = meta.and_then(|m| m.first("office:meta")) else {
        return (None, None, None, Vec::new());
    };
    let keywords = root
        .elements("meta:keyword")
        .map(|k| k.all_text().trim().to_owned())
        .filter(|k| !k.is_empty())
        .collect();
    (
        first_text(root, "dc:title"),
        first_text(root, "meta:creation-date").and_then(|d| parse_date(&d)),
        first_text(root, "dc:date").and_then(|d| parse_date(&d)),
        keywords,
    )
}

/// What the document held that the page cannot.
#[derive(Default)]
struct Stats {
    nested_tables: usize,
    text_boxes: usize,
    notes: usize,
    drawings: usize,
    cell_lists: usize,
    deletions: usize,
    comments: usize,
}

#[derive(Default)]
struct Styles {
    parents: HashMap<String, String>,
    props: HashMap<String, Props>,
    faces: Faces,
    ordered: HashMap<String, bool>,
}

impl Styles {
    fn read(&mut self, root: &Element) {
        for decls in root.kids().filter(|e| e.name == "office:font-face-decls") {
            for face in decls.kids().filter(|e| e.name == "style:font-face") {
                if let (Some(name), Some(family)) = (face.attr("style:name"), face.attr("svg:font-family")) {
                    self.faces.insert(name.to_owned(), family.to_owned());
                }
            }
        }
        for group in root.kids().filter(|e| e.name.ends_with("styles")) {
            let automatic = group.name == "office:automatic-styles";
            for style in group.kids() {
                let Some(name) = style.attr("style:name").or(style.attr("text:name")) else {
                    continue;
                };
                match style.name.as_str() {
                    "style:style" => {
                        if let Some(parent) = style.attr("style:parent-style-name") {
                            self.parents.insert(name.to_owned(), parent.to_owned());
                        }
                        if let Some(text) = style.first("style:text-properties") {
                            let direct = automatic || style.attr("style:family") == Some("text");
                            self.props
                                .insert(name.to_owned(), Props::read(text, direct, &self.faces));
                        }
                    }
                    "text:list-style" => {
                        let ordered = style
                            .kids()
                            .next()
                            .is_some_and(|level| level.name == "text:list-level-style-number");
                        self.ordered.insert(name.to_owned(), ordered);
                    }
                    _ => {}
                }
            }
        }
    }

    /// The style and its parents, nearest first.
    fn chain<'a>(&'a self, name: &'a str) -> Vec<&'a str> {
        let mut chain = Vec::new();
        let mut current = Some(name);
        while let Some(style) = current {
            if chain.len() >= 8 || chain.contains(&style) {
                break;
            }
            chain.push(style);
            current = self.parents.get(style).map(String::as_str);
        }
        chain
    }

    /// The marks a text style gives, on top of `base`.
    fn marks(&self, name: &str, base: &Marks) -> Marks {
        let mut marks = base.clone();
        for style in self.chain(name).into_iter().rev() {
            if let Some(props) = self.props.get(style) {
                props.apply(&mut marks);
            }
        }
        marks
    }

    fn is_code(&self, name: &str) -> bool {
        self.chain(name).iter().any(|s| {
            let lower = s.to_lowercase();
            lower.contains("preformatted") || lower.contains("source_20_code") || lower == "code"
        })
    }

    fn is_title(&self, name: &str) -> bool {
        self.chain(name).contains(&"Title")
    }
}

struct Walker<'a> {
    styles: &'a Styles,
    stats: Stats,
    first_title: Option<String>,
}

impl Walker<'_> {
    fn blocks(&mut self, parent: &Element, out: &mut Vec<Block>) {
        for child in parent.kids() {
            self.block(child, out);
        }
    }

    fn block(&mut self, child: &Element, out: &mut Vec<Block>) {
        {
            match child.name.as_str() {
                "text:h" => {
                    let content = self.paragraph(child);
                    if content.is_empty() {
                        return;
                    }
                    let level = child
                        .attr("text:outline-level")
                        .and_then(|l| l.parse::<u8>().ok())
                        .unwrap_or(1)
                        .clamp(1, 6);
                    if self.first_title.is_none() {
                        self.first_title = Some(plain_text(&content));
                    }
                    out.push(Block::Heading { level, content });
                }
                "text:p" => self.text_paragraph(child, out),
                "text:list" => {
                    let list = self.list(child, None);
                    out.extend(list);
                }
                "table:table" => {
                    let table = self.table(child, false);
                    out.push(table);
                }
                "text:note" => self.stats.notes += 1,
                // The text that changes took out, which LibreOffice keeps at the top of the file.
                "text:tracked-changes" => {
                    let regions = child.elements("text:changed-region");
                    self.stats.deletions += regions.filter(|r| r.first("text:deletion").is_some()).count();
                }
                "office:annotation" => self.stats.comments += 1,
                // A picture or text box that is tied to the page instead of a paragraph.
                "draw:frame" => {
                    let mut content = Vec::new();
                    self.frame(child, &mut content);
                    while matches!(content.last(), Some(Inline::HardBreak)) {
                        content.pop();
                    }
                    if !content.is_empty() {
                        out.push(Block::Paragraph(content));
                    }
                }
                "draw:g" | "draw:custom-shape" => self.stats.drawings += 1,
                // Sections, tables of contents, and anything else that wraps blocks.
                _ => self.blocks(child, out),
            }
        }
    }

    fn text_paragraph(&mut self, element: &Element, out: &mut Vec<Block>) {
        let style = element.attr("text:style-name").unwrap_or("");
        if self.styles.is_code(style) {
            let text = element.all_text();
            match out.last_mut() {
                Some(Block::Code { text: last, .. }) => {
                    last.push('\n');
                    last.push_str(&text);
                }
                _ => out.push(Block::Code {
                    language: String::new(),
                    text,
                }),
            }
            return;
        }
        let content = self.paragraph_with(element, &self.styles.marks(style, &Marks::none()));
        if content.is_empty() {
            return;
        }
        if self.styles.is_title(style) {
            if self.first_title.is_none() {
                self.first_title = Some(plain_text(&content));
            }
            out.push(Block::Heading { level: 1, content });
        } else {
            out.push(Block::Paragraph(content));
        }
    }

    fn paragraph(&mut self, element: &Element) -> Vec<Inline> {
        let style = element.attr("text:style-name").unwrap_or("");
        let base = self.styles.marks(style, &Marks::none());
        self.paragraph_with(element, &base)
    }

    fn paragraph_with(&mut self, element: &Element, marks: &Marks) -> Vec<Inline> {
        let mut out = Vec::new();
        self.inlines(element, marks, &mut out);
        while matches!(out.last(), Some(Inline::HardBreak)) {
            out.pop();
        }
        // Trailing and leading spaces make a paragraph look empty, so they go.
        trim(&mut out);
        out
    }

    fn inlines(&mut self, element: &Element, marks: &Marks, out: &mut Vec<Inline>) {
        for node in &element.children {
            let child = match node {
                Node::Text(text) => {
                    let text = collapse(text, out);
                    push_text(out, &text, marks);
                    continue;
                }
                Node::Element(child) => child,
            };
            match child.name.as_str() {
                "text:s" => {
                    let count = child.attr("text:c").and_then(|c| c.parse::<usize>().ok()).unwrap_or(1);
                    push_text(out, &" ".repeat(count.min(200)), marks);
                }
                "text:tab" => push_text(out, " ", marks),
                "text:line-break" => out.push(Inline::HardBreak),
                "text:span" => {
                    let inner = self.styles.marks(child.attr("text:style-name").unwrap_or(""), marks);
                    self.inlines(child, &inner, out);
                }
                "text:a" => {
                    let mut inner = marks.clone();
                    if let Some(ImportLink::Keep(link)) = child.attr("xlink:href").map(dest::for_import) {
                        inner.link = Some(link);
                    }
                    self.inlines(child, &inner, out);
                }
                "draw:frame" => self.frame(child, out),
                "text:note" => self.stats.notes += 1,
                "office:annotation" => self.stats.comments += 1,
                "text:soft-page-break" | "text:bookmark" | "text:bookmark-start" | "text:bookmark-end" => {}
                _ => self.inlines(child, marks, out),
            }
        }
    }

    /// A frame holds a picture, a text box, or something drawn.
    fn frame(&mut self, frame: &Element, out: &mut Vec<Inline>) {
        if let Some(image) = frame.first("draw:image") {
            if let Some(href) = image
                .attr("xlink:href")
                .filter(|h| !h.starts_with('#') && !h.contains("://"))
            {
                let alt = frame
                    .first("svg:desc")
                    .or(frame.first("svg:title"))
                    .map(|d| d.all_text().trim().to_owned())
                    .unwrap_or_default();
                out.push(Inline::Image {
                    dest: format!("odt:{}", href.trim_start_matches("./")),
                    alt,
                });
                return;
            }
        }
        if let Some(text_box) = frame.first("draw:text-box") {
            self.stats.text_boxes += 1;
            let lines = self.cell(text_box);
            if !lines.is_empty() {
                if !out.is_empty() {
                    out.push(Inline::HardBreak);
                }
                out.extend(lines);
                out.push(Inline::HardBreak);
            }
            return;
        }
        self.stats.drawings += 1;
    }

    fn list(&mut self, element: &Element, inherited: Option<bool>) -> Vec<Block> {
        let ordered = element
            .attr("text:style-name")
            .and_then(|s| self.styles.ordered.get(s).copied())
            .or(inherited)
            .unwrap_or(false);
        let mut items = Vec::new();
        for item in element
            .kids()
            .filter(|i| i.name == "text:list-item" || i.name == "text:list-header")
        {
            let mut blocks = Vec::new();
            for child in item.kids() {
                if child.name == "text:list" {
                    blocks.extend(self.list(child, Some(ordered)));
                } else {
                    self.block(child, &mut blocks);
                }
            }
            if !blocks.is_empty() {
                items.push(Item { task: None, blocks });
            }
        }
        if items.is_empty() {
            return Vec::new();
        }
        vec![Block::List {
            ordered,
            start: 1,
            items,
        }]
    }

    fn table(&mut self, table: &Element, nested: bool) -> Block {
        if nested {
            self.stats.nested_tables += 1;
        }
        let mut header_rows = 0;
        let mut rows: Vec<Vec<Vec<Inline>>> = Vec::new();
        // Repeats multiply: 64 columns of 64 rows of every cell. They stop adding cells at the table's cell budget,
        // so a small file never becomes billions of cells.
        let mut budget = MAX_TABLE_CELLS;
        for group in table.kids() {
            match group.name.as_str() {
                "table:table-header-rows" => {
                    for row in group.elements("table:table-row") {
                        self.row(row, &mut rows, &mut budget);
                    }
                    header_rows = rows.len();
                }
                "table:table-row" => self.row(group, &mut rows, &mut budget),
                "table:table-rows" => {
                    for row in group.elements("table:table-row") {
                        self.row(row, &mut rows, &mut budget);
                    }
                }
                _ => {}
            }
        }
        // A table sheet sets a row of cells that are all empty past the last real one, so drop trailing empties.
        while rows.last().is_some_and(|r| r.iter().all(Vec::is_empty)) {
            rows.pop();
        }
        Block::table(header_rows > 0, rows)
    }

    /// Reads a row into `rows`. A cell or a row written once is always kept; its repeats come out of `budget`, the
    /// cells the table may still add.
    fn row(&mut self, row: &Element, rows: &mut Vec<Vec<Vec<Inline>>>, budget: &mut usize) {
        let mut cells: Vec<Vec<Inline>> = Vec::new();
        for cell in row.kids() {
            let content = match cell.name.as_str() {
                "table:table-cell" => self.cell(cell),
                "table:covered-table-cell" => Vec::new(),
                _ => continue,
            };
            let repeat = cell
                .attr("table:number-columns-repeated")
                .and_then(|r| r.parse::<usize>().ok())
                .unwrap_or(1)
                .clamp(1, MAX_REPEAT);
            let repeat = if content.is_empty() { 1 } else { repeat };
            let repeat = repeat.min(*budget).max(1);
            *budget = budget.saturating_sub(repeat);
            for _ in 0..repeat {
                cells.push(content.clone());
            }
        }
        let again = row
            .attr("table:number-rows-repeated")
            .and_then(|r| r.parse::<usize>().ok())
            .unwrap_or(1)
            .clamp(1, MAX_REPEAT);
        let again = if cells.iter().all(Vec::is_empty) { 1 } else { again };
        let extra = (again - 1).min(*budget / cells.len().max(1));
        *budget = budget.saturating_sub(extra * cells.len());
        for _ in 0..extra {
            rows.push(cells.clone());
        }
        rows.push(cells);
    }

    /// The items of a list as lines of a cell, which holds only text.
    fn cell_list(&mut self, list: &Element, out: &mut Vec<Inline>) {
        let style = list.attr("text:style-name").unwrap_or("");
        let ordered = self.styles.ordered.get(style).copied().unwrap_or(false);
        for (n, item) in list.elements("text:list-item").enumerate() {
            let sign = if ordered {
                format!("{}. ", n + 1)
            } else {
                "\u{2022} ".to_owned()
            };
            let content = self.cell(item);
            if !content.is_empty() {
                if !out.is_empty() {
                    out.push(Inline::HardBreak);
                }
                out.push(Inline::text(sign));
                out.extend(content);
            }
        }
    }

    fn cell(&mut self, cell: &Element) -> Vec<Inline> {
        let mut out = Vec::new();
        for child in cell.kids() {
            if child.name == "text:list" {
                self.stats.cell_lists += 1;
                self.cell_list(child, &mut out);
                continue;
            }
            let line = match child.name.as_str() {
                "text:p" | "text:h" => self.paragraph(child),
                "table:table" => {
                    self.stats.nested_tables += 1;
                    let text = child.all_text();
                    vec![Inline::text(text.split_whitespace().collect::<Vec<_>>().join(" "))]
                }
                _ => continue,
            };
            if line.is_empty() {
                continue;
            }
            if !out.is_empty() {
                out.push(Inline::HardBreak);
            }
            out.extend(line);
        }
        out
    }
}

/// Collapses runs of white space to one space, as OpenDocument does, and drops a space after one already there.
fn collapse(text: &str, so_far: &[Inline]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space = match so_far.last() {
        Some(Inline::Text { text, .. }) => text.ends_with(' '),
        Some(_) | None => true,
    };
    for c in text.chars() {
        if c.is_whitespace() {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    out
}

fn trim(inlines: &mut Vec<Inline>) {
    while let Some(Inline::Text { text, .. }) = inlines.last_mut() {
        let trimmed = text.trim_end().len();
        text.truncate(trimmed);
        if text.is_empty() {
            inlines.pop();
        } else {
            break;
        }
    }
    while let Some(Inline::Text { text, .. }) = inlines.first_mut() {
        let rest = text.trim_start().to_owned();
        if rest.is_empty() {
            inlines.remove(0);
        } else {
            *text = rest;
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::testing::{png_bytes, zip_bytes, TestEnv};

    const CONTENT: &str = r#"<office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="b" xmlns:xlink="x" xmlns:draw="d">
      <office:automatic-styles>
        <style:style style:name="T1"><style:text-properties fo:font-weight="bold"/></style:style>
        <text:list-style style:name="L1"><text:list-level-style-number/></text:list-style>
      </office:automatic-styles>
      <office:body><office:text>
        <text:h text:outline-level="1">Plan</text:h>
        <text:p>Some <text:span text:style-name="T1">bold</text:span> text with a
          <text:a xlink:href="https://example.org/">link</text:a>.</text:p>
        <text:list text:style-name="L1"><text:list-item><text:p>First</text:p></text:list-item>
          <text:list-item><text:p>Second</text:p></text:list-item></text:list>
        <table:table><table:table-header-rows><table:table-row>
          <table:table-cell><text:p>Name</text:p></table:table-cell><table:table-cell><text:p>Qty</text:p></table:table-cell>
        </table:table-row></table:table-header-rows>
        <table:table-row><table:table-cell><text:p>Pens</text:p></table:table-cell>
          <table:table-cell><text:p>4</text:p></table:table-cell></table:table-row></table:table>
        <text:p><draw:frame><draw:image xlink:href="Pictures/a.png"/></draw:frame></text:p>
      </office:text></office:body></office:document-content>"#;

    #[test]
    fn a_text_document_becomes_a_page_with_its_formatting() {
        let bytes = zip_bytes(&[
            ("content.xml", CONTENT.as_bytes()),
            ("Pictures/a.png", &png_bytes()),
            (
                "meta.xml",
                b"<office:document-meta><office:meta><dc:title>Quarter plan</dc:title>\
                  <meta:keyword>work</meta:keyword></office:meta></office:document-meta>",
            ),
        ]);
        let mut parts = Parts::from_reader(Cursor::new(bytes)).expect("opens");
        let world = TestEnv::new();
        let env = world.env();
        let done = convert_parts(&mut parts, "plan", &env).expect("converts");
        let page = &done.pages[0].page.page;
        assert_eq!(page.title, "Quarter plan");
        assert_eq!(page.tags, ["work"]);
        assert_eq!(page.blocks.len(), 3, "text, table, image");
        let text = page.blocks.iter().find_map(|b| match &b.data {
            opennote_core::model::BlockData::Text(t) => Some(t.markdown.to_string()),
            _ => None,
        });
        let text = text.expect("a text block");
        assert!(text.contains("# Plan") && text.contains("**bold**"), "{text}");
        assert!(
            text.contains("[link](https://example.org/)") && text.contains("1. First"),
            "{text}"
        );
    }

    /// The Markdown of the first text block of a converted `content.xml` body.
    fn import_text(styles: &str, body: &str) -> String {
        let xml = format!(
            r#"<office:document-content xmlns:office="o" xmlns:text="t"><office:font-face-decls>
            <style:font-face style:name="Liberation Serif1" svg:font-family="&apos;Liberation Serif&apos;, serif"/>
            </office:font-face-decls><office:automatic-styles>{styles}</office:automatic-styles>
            <office:body><office:text>{body}</office:text></office:body></office:document-content>"#
        );
        let bytes = zip_bytes(&[("content.xml", xml.as_bytes())]);
        let mut parts = Parts::from_reader(Cursor::new(bytes)).expect("opens");
        let world = TestEnv::new();
        let env = world.env();
        let done = convert_parts(&mut parts, "plan", &env).expect("converts");
        let text = done.pages[0]
            .page
            .page
            .blocks
            .iter()
            .find_map(|b| match &b.data {
                opennote_core::model::BlockData::Text(t) => Some(t.markdown.to_string()),
                _ => None,
            })
            .expect("a text block");
        text
    }

    #[test]
    fn a_bold_span_inside_a_font_span_keeps_the_font() {
        let styles = r#"<style:style style:name="T1" style:family="text"><style:text-properties fo:font-family="Georgia"/></style:style>
            <style:style style:name="T2" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
            <style:style style:name="P1" style:family="paragraph"><style:text-properties fo:font-family="Georgia"/></style:style>"#;
        let nested = import_text(
            styles,
            r#"<text:p><text:span text:style-name="T1">one <text:span text:style-name="T2">two</text:span> three</text:span></text:p>"#,
        );
        // Every word keeps Georgia, the bold one too.
        assert_eq!(nested.matches("data-font=\"Georgia\"").count(), 3, "{nested}");
        assert!(
            nested.contains("**<span data-font=\"Georgia\">two</span>**"),
            "{nested}"
        );
        let para = import_text(
            styles,
            r#"<text:p text:style-name="P1">a <text:span text:style-name="T2">b</text:span> c</text:p>"#,
        );
        assert!(para.contains("<span data-font=\"Georgia\">b</span>"), "{para}");
    }

    #[test]
    fn declared_fonts_sizes_and_spacing_import_in_the_grammar_units() {
        let styles = r##"<style:style style:name="T1" style:family="text"><style:text-properties style:font-name="Liberation Serif1"
              fo:font-size="10.5pt" fo:letter-spacing="0.035cm" style:text-underline-style="wave"
              style:text-underline-color="#ff0000"/></style:style>"##;
        let out = import_text(
            styles,
            r#"<text:p><text:span text:style-name="T1">x</text:span></text:p>"#,
        );
        // The face declaration names the family; 0.035 cm is 0.992 pt, which rounds to 1 on the 0.05 step.
        assert!(
            out.contains("Liberation Serif") && !out.contains("Liberation Serif1"),
            "{out}"
        );
        assert!(
            out.contains("data-size=\"10.5\"")
                && out.contains("data-line=\"wave\"")
                && out.contains("data-line-color=\"#ff0000\""),
            "{out}"
        );
        assert!(out.contains("data-tracking=\"1\""), "{out}");
    }

    #[test]
    fn a_file_without_content_is_refused_with_its_name() {
        let bytes = zip_bytes(&[("mimetype", b"x")]);
        let mut parts = Parts::from_reader(Cursor::new(bytes)).expect("opens");
        let world = TestEnv::new();
        let env = world.env();
        let error = convert_parts(&mut parts, "plan", &env)
            .map(|_| ())
            .expect_err("refused");
        assert!(error.to_string().contains("content.xml"), "{error}");
    }

    #[test]
    fn repeated_cells_and_rows_stop_at_the_table_cell_budget() {
        // 600 cells repeated 64 times each, in a row repeated 64 times, make 2.5 million cells from a file of
        // 60 KB. A larger file multiplies that into billions.
        let cell = r#"<table:table-cell table:number-columns-repeated="64"><text:p>x</text:p></table:table-cell>"#;
        let xml = format!(
            r#"<table:table><table:table-row table:number-rows-repeated="64">{}</table:table-row></table:table>"#,
            cell.repeat(600)
        );
        let root = super::super::xmltree::parse(&xml);
        let styles = Styles::default();
        let mut walker = Walker {
            styles: &styles,
            stats: Stats::default(),
            first_title: None,
        };
        let Block::Table { rows, .. } = walker.table(&root, false) else {
            panic!("a table");
        };
        let cells: usize = rows.iter().map(Vec::len).sum();
        assert!(cells <= MAX_TABLE_CELLS, "{cells} cells");
        assert_eq!(rows[0].len(), 600 * 64);
    }

    /// The page's blocks in order as Markdown or `picture`, and the report's lines, for a body with one picture.
    fn shown(body: &str) -> (Vec<String>, Vec<String>) {
        let xml = format!(
            r#"<office:document-content><office:body><office:text>{body}</office:text></office:body></office:document-content>"#
        );
        let bytes = zip_bytes(&[("content.xml", xml.as_bytes()), ("Pictures/a.png", &png_bytes())]);
        let mut parts = Parts::from_reader(Cursor::new(bytes)).expect("opens");
        let world = TestEnv::new();
        let done = convert_parts(&mut parts, "plan", &world.env()).expect("converts");
        let mut blocks: Vec<_> = done.pages[0].page.page.blocks.iter().collect();
        blocks.sort_by(|a, b| a.order.cmp(&b.order));
        let blocks = blocks
            .iter()
            .map(|b| match &b.data {
                opennote_core::model::BlockData::Text(t) => t.markdown.to_string(),
                opennote_core::model::BlockData::Image(_) => "picture".to_owned(),
                opennote_core::model::BlockData::Table(t) => {
                    let cells = t.rows.iter().flat_map(|r| r.cells.values());
                    cells.map(|c| c.markdown.clone()).collect::<Vec<_>>().join(";")
                }
                _ => "other".to_owned(),
            })
            .collect();
        let entries = done.pages[0].report.entries.iter().map(|e| e.what.clone()).collect();
        (blocks, entries)
    }

    #[test]
    fn deleted_text_and_comments_stay_out_of_the_text_and_are_reported() {
        let (blocks, report) = shown(
            "<text:tracked-changes><text:changed-region><text:deletion><office:change-info><dc:creator>Ann</dc:creator>\
             <dc:date>2026-01-01</dc:date></office:change-info><text:p>Old salary</text:p></text:deletion>\
             </text:changed-region><text:changed-region><text:insertion><office:change-info><dc:creator>Ann</dc:creator>\
             </office:change-info></text:insertion></text:changed-region></text:tracked-changes>\
             <text:p>The price<office:annotation><dc:creator>Bob</dc:creator><text:p>Too high?</text:p>\
             </office:annotation> is 5<office:annotation-end/>.</text:p>",
        );
        assert_eq!(blocks, ["The price is 5."]);
        assert!(report.contains(&"1 tracked deletion".to_owned()), "{report:?}");
        assert!(report.contains(&"1 comment".to_owned()), "{report:?}");
    }

    #[test]
    fn text_boxes_and_lists_in_cells_keep_their_pictures_and_lines() {
        // LibreOffice puts a picture with a caption into a text box, and a picture tied to the page outside the text.
        let picture = r#"<draw:frame><draw:image xlink:href="Pictures/a.png"/></draw:frame>"#;
        let (blocks, _) = shown(&format!(
            "<text:p>See<draw:frame><draw:text-box><text:p>{picture}Figure 1</text:p><text:p>By Ann</text:p>\
             </draw:text-box></draw:frame></text:p>"
        ));
        assert!(blocks[0].starts_with("See\\\n![](asset:"), "{blocks:?}");
        assert!(blocks[0].ends_with(")Figure 1\\\nBy Ann"), "{blocks:?}");
        let (blocks, _) = shown(&format!("{picture}<text:p>Text</text:p>"));
        assert_eq!(blocks, ["picture", "Text"]);
        let (blocks, _) = shown(
            "<table:table><table:table-row><table:table-cell><text:p>To do</text:p><text:list>\
             <text:list-item><text:p>Milk</text:p></text:list-item><text:list-item><text:p>Eggs</text:p>\
             </text:list-item></text:list></table:table-cell></table:table-row></table:table>",
        );
        assert_eq!(blocks, ["To do\\\n\u{2022} Milk\\\n\u{2022} Eggs"]);
    }

    #[test]
    fn a_file_with_a_password_is_refused_instead_of_coming_in_empty() {
        let manifest = r#"<manifest:manifest><manifest:file-entry manifest:full-path="content.xml">
            <manifest:encryption-data/></manifest:file-entry></manifest:manifest>"#;
        let refused = |parts: &[(&str, &[u8])]| {
            let mut parts = Parts::from_reader(Cursor::new(zip_bytes(parts))).expect("opens");
            let world = TestEnv::new();
            let done = convert_parts(&mut parts, "plan", &world.env());
            done.map(|_| ()).expect_err("refused").to_string()
        };
        let noise: &[u8] = &[7, 200, 9, 31, 4, 77, 250, 1];
        let error = refused(&[("content.xml", noise), ("META-INF/manifest.xml", manifest.as_bytes())]);
        assert!(error.contains("password"), "{error}");
        let error = refused(&[("content.xml", noise)]);
        assert!(error.contains("no text"), "{error}");
    }
}
