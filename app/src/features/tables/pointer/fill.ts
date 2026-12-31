// What the fill handle writes (DESIGN.md sections 12 and 13.6), as a pure function of the cells' text. The handle
// extends a box along one axis. Each line of the box (a column when filling down or up, a row when filling right
// or left) is continued on its own. A line with a formula copies its cells, with the references moved.
import { continueSeries } from '../engine/series';
import type { SeriesOptions } from '../engine/series';
import type { Box, GridCell, Texts } from '../keys/grid';
import { filledText } from '../smart/fill';

/** How a drop fills: the series rules, plain copies, or (for the menu after the drop) only the formats. */
export type FillMode = 'series' | 'copy' | 'formats' | 'values';

export type Direction = 'down' | 'up' | 'right' | 'left';

export interface FillWrite {
  /** The cell that is written. */
  at: GridCell;
  /** The source cell its format comes from. */
  from: GridCell;
  /** The new text, or null when only the format is written. */
  text: string | null;
}

/** The axis and the new box when a drag from `source` reaches `over`; null when it stays inside. */
export function targetOf(source: Box, over: GridCell): { box: Box; direction: Direction } | null {
  const below = over.row - source.bottom;
  const above = source.top - over.row;
  const right = over.column - source.right;
  const left = source.left - over.column;
  const farthest = Math.max(below, above, right, left);
  if (farthest <= 0) return null;
  if (farthest === below) return { box: { ...source, bottom: over.row }, direction: 'down' };
  if (farthest === above) return { box: { ...source, top: over.row }, direction: 'up' };
  if (farthest === right) return { box: { ...source, right: over.column }, direction: 'right' };
  return { box: { ...source, left: over.column }, direction: 'left' };
}

const isFormula = (text: string) => text.trim().startsWith('=');
const at = (texts: Texts, cell: GridCell) => texts[cell.row]?.[cell.column] ?? '';
const range = (first: number, last: number): number[] =>
  Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => first + i);

/**
 * The writes that fill from `source` out to `box`. `mode` series continues numbers, dates, names, and counted text;
 * copy repeats the cells; formats writes only the formats (text null); values is the series without formats, which
 * the caller sees in `formats` of the result. The `hidden` rows (a filter's) are neither read nor written.
 */
export function planFill(
  texts: Texts,
  source: Box,
  box: Box,
  direction: Direction,
  mode: FillMode,
  options: SeriesOptions = {},
  hidden: ReadonlySet<number> = new Set(),
): { writes: FillWrite[]; formats: boolean } {
  const vertical = direction === 'down' || direction === 'up';
  const forward = direction === 'down' || direction === 'right';
  const rows = (first: number, last: number) => range(first, last).filter((row) => !hidden.has(row));
  // The columns (or rows) that are each continued, the source's cells along one of them, and the cells past them, all
  // in the order of the fill: the source cell nearest the new cells is last, and the nearest new cell is first.
  const lines = vertical ? range(source.left, source.right) : rows(source.top, source.bottom);
  const own = vertical ? rows(source.top, source.bottom) : range(source.left, source.right);
  const past = vertical
    ? forward
      ? rows(source.bottom + 1, box.bottom)
      : rows(box.top, source.top - 1)
    : forward
      ? range(source.right + 1, box.right)
      : range(box.left, source.left - 1);
  if (!forward) {
    own.reverse();
    past.reverse();
  }
  const count = past.length;
  const writes: FillWrite[] = [];
  if (count === 0 || own.length === 0) return { writes, formats: mode !== 'values' };
  const cell = (line: number, along: number): GridCell =>
    vertical ? { row: along, column: line } : { row: line, column: along };
  for (const line of lines) {
    const cells = own.map((along) => cell(line, along));
    const values = cells.map((cell) => at(texts, cell));
    const series =
      mode === 'series' || mode === 'values'
        ? !values.some(isFormula) && continueSeries(values, count, options)
        : false;
    for (let i = 0; i < count; i++) {
      const target = cell(line, past[i]);
      // A copy repeats the line, starting from its first cell in the direction of the fill.
      const from = cells[i % cells.length];
      let text: string | null;
      if (mode === 'formats') text = null;
      else if (series) text = series[i];
      else {
        const own = at(texts, from);
        text = isFormula(own) ? filledText(own.trim(), target.row - from.row, target.column - from.column) : own;
      }
      writes.push({ at: target, from, text });
    }
  }
  return { writes, formats: mode !== 'values' };
}
