//! Tables of ENML and HTML. A table cell of OpenNote holds lines of text, so lists, quotes, code, and tables inside
//! a cell become lines of it.

use super::style::descendants;
use super::{Converter, Piece};
use crate::doc::{Block, Inline, Item, Marks};
use crate::import::xmltree::{Element, Node};

impl Converter<'_> {
    pub(super) fn table(&mut self, e: &Element, marks: &Marks, pieces: &mut Vec<Piece>) {
        for caption in descendants(e, "caption") {
            pieces.extend(self.blocks(&caption.children, marks));
        }
        let mut rows = Vec::new();
        let mut header = false;
        let mut spans = Spans::default();
        for row in descendants(e, "tr") {
            let cells: Vec<&Element> = row
                .children
                .iter()
                .filter_map(|n| match n {
                    Node::Element(c) if c.name == "td" || c.name == "th" => Some(c),
                    _ => None,
                })
                .collect();
            header |= rows.is_empty() && cells.iter().any(|c| c.name == "th");
            let mut out = Vec::new();
            spans.next_row();
            for cell in cells {
                let content = self.cell(cell, marks);
                self.stats.merged_cells += usize::from(spans.place(cell, content, &mut out));
            }
            rows.push(out);
        }
        if !rows.is_empty() {
            pieces.push(Piece::Block(Block::table(header, rows)));
        }
    }

    /// The inlines of a table cell: its lines, joined by breaks.
    fn cell(&mut self, cell: &Element, marks: &Marks) -> Vec<Inline> {
        let mut lines = Vec::new();
        for piece in self.blocks(&cell.children, marks) {
            if let Piece::Block(block) = piece {
                self.cell_lines(block, &mut lines);
            }
        }
        join(lines, &Inline::HardBreak)
    }

    /// Adds a block of a cell as lines, and counts it when it was more than a line.
    fn cell_lines(&mut self, block: Block, lines: &mut Vec<Vec<Inline>>) {
        let plain = matches!(block, Block::Paragraph(_) | Block::Heading { .. } | Block::Break);
        self.stats.cell_parts += usize::from(!plain);
        match block {
            Block::Paragraph(content) | Block::Heading { content, .. } => lines.push(content),
            Block::List { ordered, start, items } => {
                for (item, number) in items.into_iter().zip((0..).map(|n| start.saturating_add(n))) {
                    self.item_lines(item, ordered.then_some(number), lines);
                }
            }
            Block::Quote(blocks) => blocks.into_iter().for_each(|b| self.cell_lines(b, lines)),
            Block::Callout { title, blocks, .. } => {
                lines.push(title);
                blocks.into_iter().for_each(|b| self.cell_lines(b, lines));
            }
            Block::Code { text, .. } => {
                let code = Marks {
                    code: true,
                    ..Marks::none()
                };
                lines.extend(text.lines().map(|l| vec![Inline::marked(l, code.clone())]));
            }
            Block::Table { rows, .. } => {
                lines.extend(rows.into_iter().map(|row| join(row, &Inline::text(" | "))));
            }
            Block::Break => {}
        }
    }

    /// Adds a list item, with its bullet, number, or check box as a character.
    fn item_lines(&mut self, item: Item, number: Option<u64>, lines: &mut Vec<Vec<Inline>>) {
        let first = lines.len();
        item.blocks.into_iter().for_each(|b| self.cell_lines(b, lines));
        let mark = match (item.task, number) {
            (Some(true), _) => "\u{2611} ".to_owned(),
            (Some(false), _) => "\u{2610} ".to_owned(),
            (None, Some(number)) => format!("{number}. "),
            (None, None) => "\u{2022} ".to_owned(),
        };
        if let Some(line) = lines.get_mut(first) {
            line.insert(0, Inline::text(mark));
        }
    }
}

/// The widest row that the cells before a cell can push it to. A page can claim spans of any size.
const MAX_SPANNED: usize = 1_000;

/// The columns that merged cells take, so the cells after them stay under their own heading.
#[derive(Default)]
struct Spans {
    /// For each column, how many rows a cell above still covers, counting the row being read.
    covered: Vec<usize>,
    /// The first column of the row that no cell has taken.
    next: usize,
}

impl Spans {
    fn next_row(&mut self) {
        self.next = 0;
        self.covered.iter_mut().for_each(|rows| *rows = rows.saturating_sub(1));
    }

    /// Puts a cell in the next free column of `row`, after empty cells for the columns that merged cells take.
    /// Returns whether the cell is a merged one itself.
    fn place(&mut self, cell: &Element, content: Vec<Inline>, row: &mut Vec<Vec<Inline>>) -> bool {
        while self.covered.get(self.next).is_some_and(|rows| *rows > 0) {
            self.next += 1;
        }
        row.resize(self.next.max(row.len()), Vec::new());
        row.push(content);
        let span = |name: &str| cell.attr(name).and_then(|s| s.trim().parse().ok()).unwrap_or(1).max(1);
        let (columns, rows): (usize, usize) = (span("colspan"), span("rowspan"));
        let start = row.len() - 1;
        self.next = start.saturating_add(columns).min(MAX_SPANNED).max(start + 1);
        self.covered.resize(self.next.max(self.covered.len()), 0);
        self.covered[start..self.next].fill(rows);
        columns > 1 || rows > 1
    }
}

/// The lines or cells that hold something, with `between` between them.
fn join(parts: Vec<Vec<Inline>>, between: &Inline) -> Vec<Inline> {
    let mut out = Vec::new();
    for part in parts.into_iter().filter(|part| !part.is_empty()) {
        if !out.is_empty() {
            out.push(between.clone());
        }
        out.extend(part);
    }
    out
}
