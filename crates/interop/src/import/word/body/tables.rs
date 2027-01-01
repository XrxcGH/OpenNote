//! Tables of the body: their cells as text with line breaks, held to the table's grid.

use super::{Item, Kind, Para, Reader};
use crate::doc::{Block, Inline, Marks};
use crate::import::sheet::MAX_TABLE_CELLS;
use crate::import::word::styles::{child, children, val, StyleKind};
use crate::import::xmltree::{Element, Node};

/// The most grid columns one table cell may span when the table names no grid. Word itself makes tables of at most
/// 63 columns.
const MAX_SPAN: usize = 64;

/// The rows of a table or the cells of a row, in order, with those inside content controls and custom XML.
fn parts<'e>(parent: &'e Element, name: &str, found: &mut Vec<&'e Element>) {
    for node in &parent.children {
        let Node::Element(e) = node else {
            continue;
        };
        match e.name.as_str() {
            part if part == name => found.push(e),
            "w:sdt" | "w:sdtcontent" | "w:customxml" => parts(e, name, found),
            _ => {}
        }
    }
}

impl Reader<'_> {
    pub(super) fn table(&mut self, tbl: &Element) -> Option<Block> {
        let mut rows: Vec<Vec<Vec<Inline>>> = Vec::new();
        let mut header = false;
        let saved = (self.table_run.clone(), self.base.clone(), self.para_run.clone());
        self.table_run = child(tbl, "w:tblpr")
            .and_then(|p| val(p, "w:tblstyle"))
            .map(|id| self.styles.run_chain(id))
            .unwrap_or_default();
        // A list known only by its style's name starts again in each table.
        if self.in_table == 0 {
            self.counters.remove(&format!("x{}", u32::MAX - 1));
        }
        self.in_table += 1;
        // A span comes from the file and can say anything, up to billions of columns. It is held to the table's
        // grid, and the empty cells it adds to the table's cell budget, so a span never sizes an allocation.
        let grid = child(tbl, "w:tblgrid").map_or(0, |g| children(g, "w:gridcol").count());
        let widest = if grid == 0 { MAX_SPAN } else { grid.min(MAX_SPAN) };
        let mut budget = MAX_TABLE_CELLS;
        let (mut trs, mut tcs) = (Vec::new(), Vec::new());
        parts(tbl, "w:tr", &mut trs);
        for (index, tr) in trs.into_iter().enumerate() {
            let is_header = child(tr, "w:trpr").is_some_and(|p| child(p, "w:tblheader").is_some());
            header |= is_header && index == 0;
            // A row may start some columns to the right, as a table drawn with a missing corner does.
            let before = child(tr, "w:trpr")
                .and_then(|p| val(p, "w:gridbefore"))
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0)
                .min(widest)
                .min(budget);
            budget = budget.saturating_sub(before);
            let mut cells = vec![Vec::new(); before];
            tcs.clear();
            parts(tr, "w:tc", &mut tcs);
            for tc in tcs.iter().copied() {
                let props = child(tc, "w:tcpr");
                let span: usize = props
                    .and_then(|p| val(p, "w:gridspan"))
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(1)
                    .clamp(1, widest);
                let continues = props
                    .and_then(|p| child(p, "w:vmerge"))
                    .is_some_and(|m| m.attr("w:val") != Some("restart"));
                self.stats.merged_cells += usize::from(span > 1 || continues);
                cells.push(if continues { Vec::new() } else { self.cell(tc) });
                let padding = (span - 1).min(budget);
                budget = budget.saturating_sub(padding + 1);
                cells.extend(std::iter::repeat_with(Vec::new).take(padding));
            }
            if !tcs.is_empty() {
                rows.push(cells);
            }
        }
        self.in_table -= 1;
        (self.table_run, self.base, self.para_run) = saved;
        if rows.is_empty() {
            return None;
        }
        let look_first_row = child(tbl, "w:tblpr")
            .and_then(|p| child(p, "w:tbllook"))
            .and_then(|l| l.attr("w:firstrow"))
            .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
        let header = header || look_first_row;
        if header {
            // Header cells are shown in bold anyway, so bold text in them says nothing.
            for cell in rows.first_mut().into_iter().flatten() {
                for inline in cell {
                    if let Inline::Text { marks, .. } = inline {
                        marks.strong = false;
                    }
                }
            }
        }
        Some(Block::table(header, rows))
    }

    /// The text of a table cell: its paragraphs, joined by line breaks.
    pub(super) fn cell(&mut self, tc: &Element) -> Vec<Inline> {
        let mut inner = Vec::new();
        self.block_content(tc, &mut inner);
        let mut inlines: Vec<Inline> = Vec::new();
        for item in inner {
            let content = match item {
                Item::Para(para) => self.cell_line(para),
                Item::Table(Block::Table { rows, .. }) => {
                    self.stats.nested_tables += 1;
                    nested_lines(rows)
                }
                _ => continue,
            };
            if content.is_empty() {
                continue;
            }
            if !inlines.is_empty() {
                inlines.push(Inline::HardBreak);
            }
            inlines.extend(content);
        }
        inlines
    }

    /// A paragraph as a line of a cell, which holds text only: a list item gets its number or bullet and its depth, and
    /// code is marked as code.
    fn cell_line(&mut self, para: Para) -> Vec<Inline> {
        if para.inlines.is_empty() {
            return Vec::new();
        }
        let simplified = match &para.kind {
            Kind::ListItem { .. } => true,
            Kind::Styled(style) => matches!(style, StyleKind::Code | StyleKind::Quote),
        };
        self.stats.cell_blocks += usize::from(simplified);
        match para.kind {
            Kind::ListItem {
                level, ordered, start, ..
            } => {
                let depth = "\u{2003}".repeat(level as usize);
                let sign = if ordered {
                    format!("{start}.")
                } else {
                    "\u{2022}".to_owned()
                };
                let mut line = vec![Inline::text(format!("{depth}{sign} "))];
                line.extend(para.inlines);
                line
            }
            Kind::Styled(StyleKind::Code) => para.inlines.into_iter().map(as_code).collect(),
            Kind::Styled(_) => para.inlines,
        }
    }
}

fn as_code(inline: Inline) -> Inline {
    match inline {
        Inline::Text { text, marks } if !marks.math => Inline::marked(
            text,
            Marks {
                code: true,
                link: marks.link,
                ..Marks::none()
            },
        ),
        other => other,
    }
}

/// The rows of a table inside a cell, each as a line with bars between its cells.
fn nested_lines(rows: Vec<Vec<Vec<Inline>>>) -> Vec<Inline> {
    let mut out = Vec::new();
    for (r, row) in rows.into_iter().enumerate() {
        if r > 0 {
            out.push(Inline::HardBreak);
        }
        for (c, cell) in row.into_iter().enumerate() {
            if c > 0 {
                out.push(Inline::text(" | "));
            }
            out.extend(cell);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::word::body::Item;
    use crate::import::word::numbering::Numbering;
    use crate::import::word::styles::Styles;
    use crate::import::xmltree;
    use std::collections::HashMap;

    fn table_of(xml: &str) -> Vec<Vec<Vec<Inline>>> {
        let root = xmltree::parse(xml);
        let (rels, styles, numbering) = (HashMap::new(), Styles::default(), Numbering::default());
        let mut reader = Reader::new(&rels, &styles, &numbering);
        let items = reader.document(&root);
        match items.into_iter().next() {
            Some(Item::Table(Block::Table { rows, .. })) => rows,
            other => panic!("a table, not {other:?}"),
        }
    }

    #[test]
    fn a_huge_grid_span_is_held_to_the_table_grid() {
        // A span of four billion columns would take about 96 GB of empty cells.
        let rows = table_of(
            r#"<w:document><w:body><w:tbl><w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid>
            <w:tr><w:tc><w:tcPr><w:gridSpan w:val="4000000000"/></w:tcPr><w:p><w:r><w:t>wide</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr><w:tc><w:p/></w:tc><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p/></w:tc></w:tr>
            </w:tbl></w:body></w:document>"#,
        );
        assert_eq!(rows[0].len(), 3);
        assert_eq!(rows[1].len(), 3);
    }

    #[test]
    fn a_huge_grid_span_without_a_grid_is_held_to_the_widest_word_table() {
        let rows = table_of(
            r#"<w:document><w:body><w:tbl>
            <w:tr><w:tc><w:tcPr><w:gridSpan w:val="18446744073709551615"/></w:tcPr><w:p/></w:tc></w:tr>
            </w:tbl></w:body></w:document>"#,
        );
        assert_eq!(rows[0].len(), MAX_SPAN);
    }
}
