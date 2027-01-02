// Smart tables without an editor (Phase 7): how typed cells become a typed table, what a cell shows, fill, sort,
// filter, number formats, totals, and the chart a table gives. The operations run against a fake table block that
// keeps the data a real one would send.
// checks-disable-file modifiability: one describe block per feature
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { tableDataToDoc } from '../../../editor/table/mapping';
import { createMarkdownCache } from '../../../editor/markdown';
import { tableSchema } from '../../../editor/schema/schema';
import type { TableData } from '../../../editor/schema/specs';
import type { TableExtraHost } from '../../page';
import { EN_US, formatValue, totalsRow } from '../engine';
import { deriveChartData } from '../engine/chart';
import type { Table } from '../engine';
import type { WorkerLike } from '../engine/worker/client';
import { respond } from '../engine/worker/run';
import { contribute } from '../sheet';
import { applyToTable, fingerprint, readSheet, sheetPatch } from '../sheet/model';
import type { Sheet } from '../sheet/model';
import { applyPatch } from '../sheet/model/json';
import type { Json } from '../sheet/model/json';
import { gridOfData, PageBook, valuesPatch } from './book';
import { buildDecorations, displayKey, displayPlugin, errorLabel, sameDisplay, spillEdges } from './display';
import { EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { smart as smartStrings } from '../../../strings/en/smart';
import { dataMenu } from './menu';
import { EMPTY_SMART, pruneSmart, readSmart, smartPatch, withColumn } from './data';
import type { SmartData } from './data';
import { filledText, shiftFormula } from './fill';
import { buildModel, inferType, prepareModel, shownFor } from './model';
import type { Grid, SmartModel } from './model';
import { addChart, fill, filterBy, setFormat, setTotal, sortColumn } from './ops';
import { applyView, deleteView, matchesView, renameView, saveView, updateView, viewNameProblem } from './savedViews';
import type { Range, SmartInstance } from './ops';

const BETA8 = '../../../../../docs/format/fixtures/table-sheet/beta8-smart.json';
const COLUMNS = ['item', 'qty', 'price', 'total'];
const TEXT = [
  ['Item', 'Qty', 'Price', 'Total'],
  ['Pen', '2', '1.5', '=B1*C1'],
  ['Ink', '3', '4', ''],
  ['Pad', '10', '2.25', ''],
];

function dataOf(texts: readonly (readonly string[])[]): TableData {
  return {
    header: true,
    columns: COLUMNS.map((id) => ({ id, width: 160 })),
    rows: texts.map((row, r) => ({
      id: `row${r}`,
      cells: Object.fromEntries(COLUMNS.map((id, c) => [id, { markdown: row[c].replace(/[\\*]/g, '\\$&') }])),
    })),
  };
}

const plain = (markdown: string) => markdown.replace(/\\(.)/g, '$1');

const gridOf = (data: TableData): Grid => ({
  header: data.header,
  columnIds: data.columns.map((column) => column.id),
  // A bold cell reads as its text, as in the app.
  texts: data.rows.map((row) =>
    data.columns.map((column) => plain(row.cells[column.id].markdown.replace(/^\*\*(.*)\*\*$/, '$1'))),
  ),
});

interface Fake {
  inst: SmartInstance;
  data(): TableData;
  smart(): SmartData;
  says(): string[];
}

function fake(
  texts = TEXT,
  caret = { row: 1, column: 1 },
  range?: Range,
  smart: SmartData = EMPTY_SMART,
  sheet?: unknown,
): Fake {
  let data = dataOf(texts);
  let state = smart;
  const said: string[] = [];
  const host = {
    // No editor plugins, so no row is filtered out.
    editor: { state: {} },
    cache: createMarkdownCache(),
    data: () => ({ sheet }),
    table: () => data,
    announce: (text: string) => said.push(text),
    apply: async (change: (data: TableData) => TableData | null) => {
      const next = change(data);
      if (!next) return false;
      data = next;
      return true;
    },
  } as unknown as TableExtraHost;
  const inst: SmartInstance = {
    host,
    locale: EN_US,
    smart: () => state,
    model: () => buildModel(gridOf(data), state, EN_US),
    caret: () => caret,
    range: () => range ?? { row0: caret.row, row1: caret.row, col0: caret.column, col1: caret.column },
    commit: async (next, change) => {
      state = next;
      if (change) {
        const changed = change(data);
        if (changed) data = changed;
      }
    },
  };
  return { inst, data: () => data, smart: () => state, says: () => said };
}

const column = (data: TableData, index: number) =>
  data.rows.slice(1).map((row) => plain(row.cells[data.columns[index].id].markdown));

describe('shiftFormula', () => {
  it('moves relative references and keeps pinned ones', () => {
    expect(shiftFormula('B1*C1', 1, 0)).toBe('B2*C2');
    expect(shiftFormula('B1*$C$1', 2, 1)).toBe('C3*$C$1');
    expect(shiftFormula('SUM(A1:A3)', 0, 1)).toBe('SUM(B1:B3)');
  });

  it('leaves text in quotes, column names, and function names alone', () => {
    expect(shiftFormula('"A1"&[Price]&LOG10(A1)', 1, 0)).toBe('"A1"&[Price]&LOG10(A2)');
  });

  it('writes #REF! for only what leaves the table, when asked to', () => {
    expect(shiftFormula('A2+A1+$A$1', -1, 0, '#REF!')).toBe('A1+#REF!+$A$1');
    expect(shiftFormula('SUM(A1:A3)', -1, 0, '#REF!')).toBe('SUM(#REF!)');
  });

  it('refuses to leave the table', () => {
    expect(shiftFormula('A1', -1, 0)).toBeNull();
    expect(shiftFormula('A1', 0, -1)).toBeNull();
    expect(filledText('=A1+1', -1, 0)).toBe('=A1+1');
  });

  it('copies text that is not a formula', () => {
    expect(filledText('Pen', 3, 0)).toBe('Pen');
  });
});

describe('smart data', () => {
  it('reads what it understands, ignores bad values, and keeps keys it does not know (SPEC 2.9)', () => {
    const smart = readSmart({
      smart: {
        columns: { a: { type: 'currency', decimals: 2, currency: 'EUR', junk: 1 }, b: { type: 'nonsense' } },
        filters: [{ column: 'a', op: 'gt', value: '3' }, { op: 'eq' }, 7],
        charts: [
          { id: 'c1', kind: 'bar', x: 'a', series: ['b', 4] },
          { id: 'c2', kind: 'wheel', x: 'a', series: [] },
        ],
      },
    });
    expect(smart.columns).toEqual({ a: { type: 'currency', decimals: 2, currency: 'EUR', junk: 1 } });
    expect(smart.filters).toEqual([{ column: 'a', op: 'gt', value: '3' }]);
    expect(smart.charts).toEqual([{ id: 'c1', kind: 'bar', x: 'a', series: ['b'] }]);
    expect(readSmart({})).toBe(EMPTY_SMART);
  });

  it('keeps the choices an import gave a column', () => {
    const smart = readSmart({ smart: { columns: { s: { type: 'text', choices: ['Done', 3, 'Reading'] } } } });
    expect(smart.columns).toEqual({ s: { type: 'text', choices: ['Done', 'Reading'] } });
  });

  it('stores nothing when nothing is left, and drops columns that are gone', () => {
    expect(smartPatch(EMPTY_SMART)).toEqual({ smart: null });
    const some = withColumn(EMPTY_SMART, 'a', { type: 'number' });
    expect(smartPatch(some)).toEqual({ smart: some });
    expect(withColumn(some, 'a', { type: undefined })).toEqual(EMPTY_SMART);
    expect(pruneSmart(some, ['b']).columns).toEqual({});
  });
});

describe('the typed table', () => {
  it('infers numbers, percents, and dates from the cells', () => {
    expect(inferType(['1', '2.5', '', '7'], EN_US)).toBe('number');
    expect(inferType(['10%', '20%'], EN_US)).toBe('percent');
    expect(inferType(['2026-01-05', '2026-02-09'], EN_US)).toBe('date');
    expect(inferType(['a', 'b', '3'], EN_US)).toBe('text');
    expect(inferType(['=A1', '=A2'], EN_US)).toBe('number');
  });

  it('runs formulas that name cells and shows their results', () => {
    const model = buildModel(gridOf(dataOf(TEXT)), EMPTY_SMART, EN_US);
    expect(model.names).toEqual(['Item', 'Qty', 'Price', 'Total']);
    expect(model.table.rows[0].cells[3].value).toBe(3);
    expect(shownFor(model, EMPTY_SMART, 0, 3, EN_US)).toEqual({ text: '3', kind: 'number' });
    expect(shownFor(model, EMPTY_SMART, 0, 1, EN_US)).toBeNull();
  });

  it('shows an error in words, and marks a formula that does not read as one', () => {
    const texts = [...TEXT.slice(0, 1), ['x', '0', '1', '=C1/B1'], ['y', '=1+', 'a=b', '=']];
    const model = buildModel(gridOf(dataOf(texts)), EMPTY_SMART, EN_US);
    expect(shownFor(model, EMPTY_SMART, 0, 3, EN_US)?.kind).toBe('error');
    // =1+ is a formula with a syntax error (walk 9 T4-D07-1); a lone "=" and text with "=" inside are text.
    expect(shownFor(model, EMPTY_SMART, 1, 1, EN_US)).toMatchObject({ text: '#ERROR!', kind: 'error' });
    expect(shownFor(model, EMPTY_SMART, 1, 2, EN_US)).toBeNull();
    expect(shownFor(model, EMPTY_SMART, 1, 3, EN_US)).toBeNull();
  });

  it('shows the result of a date formula as a date, as spreadsheets do (walk 9 T3-D06-1)', () => {
    const texts = [...TEXT.slice(0, 1), ['x', '=DATE(2024,2,29)+1', '=DATE(2024,3,1)-DATE(2024,2,1)', '=TODAY()']];
    const model = buildModel(gridOf(dataOf(texts)), EMPTY_SMART, EN_US);
    const asDate = (value: unknown) => formatValue(value as number, { id: 'd', name: 'D', type: 'date' }, EN_US);
    expect(model.table.rows[0].cells[1].value).toBe(45352);
    expect(shownFor(model, EMPTY_SMART, 0, 1, EN_US)).toEqual({ text: asDate(45352), kind: 'number' });
    expect(asDate(45352)).toContain('2024');
    // A date minus a date is a count of days, not a date.
    expect(shownFor(model, EMPTY_SMART, 0, 2, EN_US)?.text).toBe('29');
    expect(shownFor(model, EMPTY_SMART, 0, 3, EN_US)?.text).toBe(asDate(model.table.rows[0].cells[3].value));
  });

  it('formats a column the person picked, and only the cells that change', () => {
    const smart = withColumn(EMPTY_SMART, 'price', { type: 'currency', currency: 'USD', decimals: 2 });
    const model = buildModel(gridOf(dataOf(TEXT)), smart, EN_US);
    expect(shownFor(model, smart, 0, 2, EN_US)?.text).toBe('$1.50');
    expect(formatValue(4, model.table.columns[2], EN_US)).toBe('$4.00');
  });

  it('counts the numbers typed in a column that also holds text, and leaves codes as text', () => {
    const texts = [['Item', 'Qty', 'Price', 'Total']];
    for (const qty of ['5', 'n/a', '$1,200', '007']) texts.push(['a', qty, '', '']);
    texts.push(['b', '=SUM(B1:B4)', '=COUNT(B1:B4)', '=MAX(B1:B4)']);
    const smart = withColumn(EMPTY_SMART, 'qty', { total: 'sum' });
    const model = buildModel(gridOf(dataOf(texts)), smart, EN_US);
    expect(model.table.columns[1].type).toBe('text');
    expect(model.table.rows[4].cells.slice(2).map((cell) => cell.value)).toEqual([2, 1200]);
    expect(totalsRow(model.table, [0, 1, 2, 3])[1]).toBe(1205);
    expect(model.table.rows.slice(0, 4).map((row) => row.cells[1].value)).toEqual(['5', 'n/a', '$1,200', '007']);
    // CELL and a scatter chart read the cell as SUM does.
    const asked = [...texts, ['c', '=CELL("type", B1)', '=CELL("type", B2)', '=CELL("contents", B1)']];
    const cells = buildModel(gridOf(dataOf(asked)), smart, EN_US);
    expect(cells.table.rows[5].cells.slice(1).map((cell) => cell.value)).toEqual(['v', 'l', 5]);
    const chart = deriveChartData(
      model.table,
      [0, 1, 2, 3],
      { kind: 'scatter', x: 0, series: [1], maxBars: 10, maxPoints: 10, otherLabel: '' },
      EN_US,
    );
    expect(chart.series[0]?.points.map((point) => point.y)).toEqual([5, 1200]);
    // A column the person set to Text counts no numbers.
    const asText = buildModel(gridOf(dataOf(texts)), withColumn(smart, 'qty', { type: 'text' }), EN_US);
    expect(totalsRow(asText.table, [0, 1, 2, 3])[1]).toBeNull();
  });

  it('hides the rows a filter leaves out', () => {
    const smart: SmartData = { ...EMPTY_SMART, filters: [{ column: 'qty', op: 'gt', value: '2' }] };
    expect(buildModel(gridOf(dataOf(TEXT)), smart, EN_US).shown).toEqual([1, 2]);
  });
});

describe('sorting formulas', () => {
  const rows = [TEXT[0], ['a', '300', '', '=B1*2'], ['b', '100', '', '=B2*2'], ['c', '200', '', '=B3*2']];
  const values = (table: Fake) => table.inst.model().table.rows.map((row) => row.cells[3].value);

  it('moves each formula with its row, ascending and descending', async () => {
    const table = fake(rows);
    await sortColumn(table.inst, 1, false);
    expect(column(table.data(), 3)).toEqual(['=B1*2', '=B2*2', '=B3*2']);
    expect(values(table)).toEqual([200, 400, 600]);
    await sortColumn(table.inst, 1, true);
    expect(column(table.data(), 3)).toEqual(['=B1*2', '=B2*2', '=B3*2']);
    expect(values(table)).toEqual([600, 400, 200]);
  });

  it('keeps pinned rows and marks, and writes #REF! above row 1', async () => {
    const table = fake([TEXT[0], ['a', '3', '', '=B1*$B$1'], ['b', '2', '', ''], ['c', '1', '', '=B2+B4']]);
    table.data().rows[1].cells.total.markdown = String.raw`**\=B1\*\$B\$1**`;
    await sortColumn(table.inst, 1, false);
    const [first, , last] = column(table.data(), 3);
    expect(first).toBe('=#REF!+B2');
    expect(last).toContain('=B3*$B$1');
    expect(table.data().rows[3].cells.total.markdown.startsWith('**')).toBe(true);
  });

  it('moves them when a saved view sorts', async () => {
    const table = fake(rows, undefined, undefined, {
      ...EMPTY_SMART,
      saved: [{ id: 'v', name: 'Low first', filters: [], sort: { column: 'qty' } }],
    });
    await applyView(table.inst, 'v');
    expect(values(table)).toEqual([200, 400, 600]);
  });
});

describe('table operations', () => {
  it('sorts the rows by a column and keeps the header first', async () => {
    const table = fake();
    expect(await sortColumn(table.inst, 2, true)).toBe(true);
    expect(column(table.data(), 0)).toEqual(['Ink', 'Pad', 'Pen']);
    expect(plain(table.data().rows[0].cells.item.markdown)).toBe('Item');
    expect(table.says()[0]).toBe('Sorted by Price, largest first.');
    expect(await sortColumn(table.inst, 2, true)).toBe(false);
  });

  it('fills a formula down with its references moved', async () => {
    const table = fake(TEXT, { row: 1, column: 3 }, { row0: 1, row1: 3, col0: 3, col1: 3 });
    expect(await fill(table.inst, 'down')).toBe(true);
    expect(column(table.data(), 3)).toEqual(['=B1*C1', '=B2*C2', '=B3*C3']);
    const model = table.inst.model();
    expect(model.table.rows.map((row) => row.cells[3].value)).toEqual([3, 12, 22.5]);
  });

  it('moves a formula whose cell is bold', async () => {
    const texts = [TEXT[0], ['a', '1', '2', '=B1*C1'], ['b', '3', '4', '']];
    const table = fake(texts, { row: 2, column: 3 });
    table.data().rows[1].cells.total.markdown = String.raw`**\=B1\*C1**`;
    expect(await fill(table.inst, 'down')).toBe(true);
    expect(plain(table.data().rows[2].cells.total.markdown)).toContain('=B2*C2');
    expect(table.data().rows[2].cells.total.markdown.startsWith('**')).toBe(true);
  });

  it('fills one cell from the cell above it', async () => {
    const table = fake(TEXT, { row: 2, column: 3 });
    expect(await fill(table.inst, 'down')).toBe(true);
    expect(column(table.data(), 3)[1]).toBe('=B2*C2');
    expect(await fill(fake(TEXT, { row: 1, column: 3 }).inst, 'down')).toBe(false);
  });

  it('fills down from the Data menu only into the rows a filter shows', async () => {
    const table = fake(TEXT, { row: 1, column: 1 }, { row0: 1, row1: 3, col0: 1, col1: 1 });
    // The second body row is filtered out.
    const schema = tableSchema;
    const cell = () => schema.nodes.tableCell.create(null, schema.nodes.paragraph.create());
    const doc = schema.nodes.doc.create(
      null,
      schema.nodes.table.create(
        null,
        TEXT.map(() => schema.nodes.tableRow.create(null, cell())),
      ),
    );
    const at = 1 + doc.child(0).child(0).nodeSize + doc.child(0).child(1).nodeSize;
    const hidden = Decoration.node(at, at + doc.child(0).child(2).nodeSize, {}, { kind: 'hidden' });
    let state = EditorState.create({ doc, plugins: [displayPlugin()] });
    state = state.apply(state.tr.setMeta(displayKey, DecorationSet.create(doc, [hidden])));
    Object.assign(table.inst.host.editor, { state });
    expect(await fill(table.inst, 'down')).toBe(true);
    expect(column(table.data(), 1)).toEqual(['2', '3', '2']);
  });

  it('fills right across the selection', async () => {
    const texts = [TEXT[0], ['a', '1', '', ''], ['b', '=B1+1', '', '']];
    const table = fake(texts, { row: 2, column: 1 }, { row0: 2, row1: 2, col0: 1, col1: 3 });
    expect(await fill(table.inst, 'right')).toBe(true);
    expect(plain(table.data().rows[2].cells.price.markdown)).toBe('=C1+1');
    expect(plain(table.data().rows[2].cells.total.markdown)).toBe('=D1+1');
  });

  it('filters by the value under the caret, and clears the filter', async () => {
    const table = fake(TEXT, { row: 2, column: 1 });
    await filterBy(table.inst, 'greater');
    expect(table.smart().filters).toEqual([{ column: 'qty', op: 'gt', value: '3' }]);
    expect(table.inst.model().shown).toEqual([2]);
    expect(table.says().at(-1)).toBe('Showing 1 of 3 rows.');
    await filterBy(table.inst, 'clear');
    expect(table.smart().filters).toEqual([]);
    expect(await filterBy(table.inst, 'clear')).toBe(false);
  });

  it('keeps a filter on a header cell from being made', async () => {
    const table = fake(TEXT, { row: 0, column: 1 });
    expect(await filterBy(table.inst, 'equal')).toBe(false);
  });

  it('sets a number format and nudges decimals', async () => {
    const table = fake();
    await setFormat(table.inst, 2, { type: 'currency' });
    expect(table.smart().columns.price).toEqual({ type: 'currency', currency: 'USD' });
    await setFormat(table.inst, 2, { moreDecimals: -1 });
    expect(table.smart().columns.price?.decimals).toBe(1);
    await setFormat(table.inst, 2, { type: null });
    expect(table.smart().columns).toEqual({});
  });

  it('adds a total that sums the rows a filter shows', async () => {
    const table = fake();
    await setTotal(table.inst, 1, 'sum');
    expect(table.smart().columns.qty?.total).toBe('sum');
    const model = table.inst.model();
    expect(model.table.columns[1].total).toBe('sum');
  });

  it('makes a chart from the number columns, or from the selected cells', async () => {
    const table = fake();
    await addChart(table.inst, 'bar');
    const [chart] = table.smart().charts;
    expect(chart).toMatchObject({ kind: 'bar', x: 'item' });
    expect(chart.series).toEqual(['qty', 'price', 'total']);
    const ranged = fake(TEXT, { row: 1, column: 0 }, { row0: 2, row1: 3, col0: 0, col1: 2 });
    await addChart(ranged.inst, 'line');
    expect(ranged.smart().charts[0]).toMatchObject({ x: 'item', series: ['qty', 'price'], rows: { from: 1, to: 2 } });
  });

  it('says so when a table has no numbers to chart', async () => {
    const table = fake([TEXT[0], ['a', 'b', 'c', 'd']]);
    expect(await addChart(table.inst, 'bar')).toBe(false);
    expect(table.says()[0]).toBe('This table has no column of numbers to chart yet.');
  });
});

describe('saved views', () => {
  it('keeps the filters and the sort a view was saved with, each view on its own', async () => {
    const table = fake(TEXT, { row: 2, column: 1 });
    await filterBy(table.inst, 'greater'); // Qty above 3
    await sortColumn(table.inst, 1, true);
    expect(column(table.data(), 1)).toEqual(['10', '3', '2']);
    expect(await saveView(table.inst, 'Big first')).toBe(true);

    await applyView(table.inst, null);
    expect(table.smart().filters).toEqual([]);
    await sortColumn(table.inst, 0, false);
    expect(column(table.data(), 0)).toEqual(['Ink', 'Pad', 'Pen']);
    await saveView(table.inst, 'By name');
    const [first, second] = table.smart().saved ?? [];
    expect(first).toMatchObject({ name: 'Big first', sort: { column: 'qty', desc: true } });
    expect(first.filters).toHaveLength(1);
    expect(second).toMatchObject({ name: 'By name', sort: { column: 'item' }, filters: [] });

    await applyView(table.inst, first.id);
    expect(table.smart().savedActive).toBe(first.id);
    expect(table.smart().filters).toEqual(first.filters);
    expect(column(table.data(), 1)).toEqual(['10', '3', '2']);
    expect(matchesView(table.smart(), first)).toBe(true);
    await applyView(table.inst, second.id);
    expect(table.smart().filters).toEqual([]);
    expect(column(table.data(), 0)).toEqual(['Ink', 'Pad', 'Pen']);
  });

  it('updates, renames, and deletes a view, and refuses a name that is empty or taken', async () => {
    const table = fake(TEXT, { row: 1, column: 1 });
    await saveView(table.inst, 'All');
    const id = table.smart().savedActive!;
    expect(viewNameProblem(table.smart(), '  ')).not.toBeNull();
    expect(viewNameProblem(table.smart(), 'all')).toMatch(/already has a view/);
    expect(await saveView(table.inst, 'ALL')).toBe(false);
    await filterBy(table.inst, 'equal');
    expect(matchesView(table.smart(), table.smart().saved![0])).toBe(false);
    await updateView(table.inst, id);
    expect(table.smart().saved![0].filters).toHaveLength(1);
    expect(await renameView(table.inst, id, 'Pens only')).toBe(true);
    expect(table.smart().saved![0].name).toBe('Pens only');
    await deleteView(table.inst, id);
    expect(table.smart().saved).toBeUndefined();
    expect(table.smart().savedActive).toBeUndefined();
  });

  it('is stored with the table, read back, and pruned when a column goes', async () => {
    const table = fake(TEXT, { row: 1, column: 1 });
    await sortColumn(table.inst, 2, false);
    await saveView(table.inst, 'Cheap first');
    const stored = smartPatch(table.smart()).smart;
    const back = readSmart({ smart: JSON.parse(JSON.stringify(stored)) });
    expect(back).toEqual(table.smart());
    const pruned = pruneSmart(back, ['item', 'qty']);
    expect(pruned.sort).toBeUndefined();
    expect(pruned.saved?.[0].sort).toBeUndefined();
    expect(readSmart({ smart: { saved: [{ id: 'a', name: '' }, { id: 'b', name: 'x' }, 7] } }).saved).toEqual([
      { id: 'b', name: 'x', filters: [] },
    ]);
  });
});

// The sheet integration (ADR 0061, ADR 0062, ADR 0065): the value cache, the error display, the worker, and menus.
const ROWS = [
  ['Item', 'Qty', 'Price', 'Total'],
  ['Pen', '2', '1.5', '=B1*C1'],
  ['Ink', '3', '4', '=D1*2'],
];
const withSheet = (texts: readonly (readonly string[])[], sheet: Record<string, unknown> = {}) => ({
  ...dataOf(texts),
  sheet,
});
const resultsOf = (data: TableData, stored: Record<string, unknown>) =>
  buildModel(gridOfData(data), readSmart(stored), EN_US, readSheet(stored)).table;

describe('the value cache', () => {
  it('writes the results of every dependent formula with the edit that changed an input (ADR 0061)', () => {
    const stored = withSheet(ROWS);
    const first = valuesPatch(stored, stored, undefined, resultsOf(stored, stored));
    // 2 x 1.5 = 3, and 3 x 2 = 6, worked by hand.
    expect(first).toEqual({
      sheet: {
        values: { row1: { total: 3 }, row2: { total: 6 } },
        valuesOf: fingerprint({ ...stored, smart: undefined }),
      },
    });
    const saved = { ...stored, sheet: first!.sheet as Record<string, unknown> };
    const edited = dataOf(ROWS.map((row, r) => (r === 1 ? ['Pen', '4', '1.5', '=B1*C1'] : row)));
    const patch = valuesPatch(saved, edited, undefined, resultsOf(edited, saved));
    // 4 x 1.5 = 6 in Total of the edited row, and 6 x 2 = 12 in the formula that reads it.
    expect(patch?.sheet).toEqual({
      values: { row1: { total: 6 }, row2: { total: 12 } },
      valuesOf: fingerprint({ ...edited, smart: undefined }),
    });
    // Undo is the inverse merge patch: it puts back both the cells and the values.
    const after = applyPatch(saved.sheet as Json, patch!.sheet as Json) as Sheet;
    expect(sheetPatch(after, saved.sheet as Sheet)).toEqual({
      sheet: { values: { row1: { total: 3 }, row2: { total: 6 } }, valuesOf: (first!.sheet as Sheet).valuesOf },
    });
  });

  it('keeps a page Beta 8 wrote without data.sheet until a formatting command gives it one', () => {
    const page = JSON.parse(readFileSync(new URL(BETA8, import.meta.url), 'utf8')) as {
      page: { blocks: { data: Record<string, unknown> }[] };
    };
    const stored = page.page.blocks[0].data;
    const data = stored as unknown as TableData;
    const results = resultsOf(data, stored);
    const formulas = results.rows.flatMap((row) => row.cells.filter((cell) => cell.formula !== undefined));
    expect(formulas).toHaveLength(4);
    expect(formulas.every((cell) => cell.value !== null)).toBe(true);
    expect(valuesPatch(stored, data, undefined, results)).toBeNull();
    expect(Object.keys(stored)).toEqual(['header', 'columns', 'rows', 'smart']);
    // Bold for the whole table: the first formatting command gives the block a sheet, then results are cached.
    const formatted = applyToTable({}, { ...data, smart: stored.smart }, { font: { bold: true } });
    const patch = valuesPatch(stored, data, formatted.patch ?? undefined, results);
    const sheet = patch?.sheet as Sheet;
    expect(sheet.styles).toBeDefined();
    // The totals read their own row, so SUM and AVERAGE are circular, cached as Excel's #REF! (DESIGN 6.7). COUNTIF
    // gives an error too: circular once its family lane lands, an unknown name before.
    const circular = { e: '#REF!' };
    expect(Object.values(sheet.values as Record<string, unknown>)).toEqual([
      {
        '01m3sbcmt0000000000000k003': circular,
        '01m3sbcmt0000000000000k004': { e: expect.stringMatching(/^#(REF!|NAME\?)$/) },
        '01m3sbcmt0000000000000k006': circular,
        '01m3sbcmt0000000000000k007': circular,
      },
    ]);
  });
});

describe('a recalculation whose results did not change', () => {
  it('draws the same, so the table sends nothing to the editor (nightly perf-typing-gate)', () => {
    const data = dataOf([...ROWS.slice(0, 1), ['x', '2', '3', '=B1*C1']]);
    const doc = tableDataToDoc(data);
    const draw = (rows: string[][]) =>
      buildDecorations(doc, buildModel(gridOfData(dataOf(rows)), EMPTY_SMART, EN_US), EMPTY_SMART, EN_US, (t) => t);
    const before = draw([...ROWS.slice(0, 1), ['x', '2', '3', '=B1*C1']]);
    expect(before.find().length).toBeGreaterThan(0);
    expect(sameDisplay(before, draw([...ROWS.slice(0, 1), ['x', '2', '3', '=B1*C1']]))).toBe(true);
    // A new result, or a result that is gone, draws again.
    expect(sameDisplay(before, draw([...ROWS.slice(0, 1), ['x', '2', '4', '=B1*C1']]))).toBe(false);
    expect(sameDisplay(before, draw([...ROWS.slice(0, 1), ['x', '2', '3', '6']]))).toBe(false);
  });
});

describe('the error display', () => {
  it('shows the Excel error token with the words in a tooltip and a description for screen readers', () => {
    const data = dataOf([...ROWS.slice(0, 1), ['x', '0', '1', '=C1/B1']]);
    const model = buildModel(gridOfData(data), EMPTY_SMART, EN_US);
    expect(shownFor(model, EMPTY_SMART, 0, 3, EN_US)).toEqual({ text: '#DIV/0!', kind: 'error', error: 'DIV0' });
    const set = buildDecorations(tableDataToDoc(data), model, EMPTY_SMART, EN_US, (typed) => typed);
    const attrs = set
      .find()
      .map((found) => (found as unknown as { type: { attrs: Record<string, string> } }).type.attrs);
    expect(attrs).toEqual([
      expect.objectContaining({
        'data-shown': '#DIV/0!',
        title: 'Divide by 0',
        'aria-description': 'Divide by zero error',
      }),
    ]);
  });

  it('marks a formula with a syntax error, says where in the tooltip, and shows #REF! for a deleted reference', () => {
    const data = dataOf([...ROWS.slice(0, 1), ['x', '=SUM(', '=#REF!+1', '']]);
    const model = buildModel(gridOfData(data), EMPTY_SMART, EN_US);
    expect(shownFor(model, EMPTY_SMART, 0, 2, EN_US)).toEqual({ text: '#REF!', kind: 'error', error: 'REF' });
    const set = buildDecorations(tableDataToDoc(data), model, EMPTY_SMART, EN_US, (typed) => typed);
    const attrs = set
      .find()
      .map((found) => (found as unknown as { type: { attrs: Record<string, string> } }).type.attrs);
    expect(attrs[0]).toEqual(
      expect.objectContaining({
        'data-shown': '#ERROR!',
        'data-error': 'SYNTAX',
        title: 'Formula error: Check the formula near the end.',
        'aria-description': 'Formula error. Check the formula near the end.',
      }),
    );
    expect(attrs[1]).toEqual(expect.objectContaining({ 'data-shown': '#REF!', 'data-error': 'REF' }));
  });

  it('says the formula of a cell that shows its result to a screen reader (walk 9 T4-D07-12)', () => {
    const data = dataOf([...ROWS.slice(0, 1), ['x', '2', '3', '=B1*C1']]);
    const model = buildModel(gridOfData(data), EMPTY_SMART, EN_US);
    const set = buildDecorations(tableDataToDoc(data), model, EMPTY_SMART, EN_US, (typed) => `Typed: ${typed}`);
    const attrs = set
      .find()
      .map((found) => (found as unknown as { type: { attrs: Record<string, string> } }).type.attrs);
    expect(attrs).toEqual([expect.objectContaining({ 'data-shown': '6', 'aria-description': 'Typed: =B1*C1' })]);
  });

  it('shows Circular for a cell in a circle of formulas, and says #BUSY! in words', () => {
    const model = buildModel(gridOfData(dataOf([...ROWS.slice(0, 1), ['x', '1', '=D1', '=C1']])), EMPTY_SMART, EN_US);
    expect(shownFor(model, EMPTY_SMART, 0, 2, EN_US)).toMatchObject({ text: 'Circular', error: 'CYCLE' });
    expect(errorLabel('BUSY')).toEqual({ words: 'Still calculating', description: 'Still calculating' });
  });

  it('outlines the cells a formula spills over', () => {
    const shown = {
      table: {
        columns: [],
        rows: [
          {
            id: 'r0',
            cells: [
              { raw: '=X', formula: 'X', value: 1 },
              { raw: '', value: 2, spill: true },
            ],
          },
          {
            id: 'r1',
            cells: [
              { raw: '', value: 3, spill: true },
              { raw: '', value: 4, spill: true },
            ],
          },
        ],
      },
    } as unknown as SmartModel;
    expect([...spillEdges(shown)]).toEqual([
      ['0,0', 'tl'],
      ['0,1', 'tr'],
      ['1,0', 'bl'],
      ['1,1', 'rb'],
    ]);
  });
});

describe('the worker and the menus', () => {
  it('calculates a page of 30,000 cells in the worker and hands every table its results', async () => {
    const head = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
    const body = Array.from({ length: 3000 }, (_, r) => ['1', '2', '3', '4', '5', '6', '7', '8', '9', `=A${r + 1}+1`]);
    const raw = prepareModel({ header: true, columnIds: head, texts: [head, ...body] }, EMPTY_SMART, EN_US).raw;
    const posted: number[] = [];
    const book = new PageBook({
      spawn: () => {
        const worker: WorkerLike = {
          onmessage: null,
          postMessage: (request) => {
            posted.push(request.tables[0].rows.length);
            queueMicrotask(() => worker.onmessage?.({ data: respond(request) }));
          },
          terminate: () => {},
        };
        return worker;
      },
    });
    const got: { busy: boolean; value: unknown }[] = [];
    const busy: boolean[] = [];
    const member = {
      element: { compareDocumentPosition: () => 0 } as unknown as Element,
      raw: () => raw,
      calculated: (table: Table, isBusy: boolean) => got.push({ busy: isBusy, value: table.rows[2].cells[9].value }),
      working: (on: boolean) => busy.push(on),
    };
    book.join(member);
    expect(book.usesWorker()).toBe(true);
    expect(book.calculateNow(member)).toBeNull();
    book.refresh();
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(posted).toEqual([3000]);
    // A3 is 1, so =A3+1 is 2.
    expect(got).toEqual([{ busy: false, value: 2 }]);
    expect(busy).toEqual([true, false]);
    // The same cells again: no second trip to the worker.
    expect(book.calculateNow(member)?.rows[2].cells[9].value).toBe(2);
    // Once the results are written back, the cells are a new table: the worker's last results still answer.
    member.raw = () => ({ ...raw });
    expect(book.calculateNow(member)).toBeNull();
    expect(book.lastCalculated(member)?.rows[2].cells[9].value).toBe(2);
    book.leave(member);
  });

  it('adds what the spreadsheet lanes put in the Data menu after the items it always had', () => {
    const before = dataMenu(fake().inst).map((item) => item.id);
    const take = contribute(
      {
        kind: 'command',
        lane: 'data-tools',
        command: { id: 'sheetTest.dedupe', title: 'tables.name', category: 'table', run: () => {} },
      },
      {
        kind: 'menuItem',
        item: { id: 'dedupe', lane: 'data-tools', menu: 'data', command: 'sheetTest.dedupe', group: 'g', order: 1 },
      },
      // A menu item whose command is not there is left out.
      {
        kind: 'menuItem',
        item: { id: 'gone', lane: 'data-tools', menu: 'data', command: 'x.gone', group: 'g', order: 2 },
      },
    );
    try {
      const after = dataMenu(fake().inst);
      // Items other lanes contribute keep their places; the new one is the only addition.
      expect(after.map((item) => item.id).filter((id) => id !== 'sheet.dedupe')).toEqual(before);
      expect(after.find((item) => item.id === 'sheet.dedupe')).toMatchObject({
        label: expect.stringContaining('Table'),
        separatorBefore: true,
      });
    } finally {
      take();
    }
  });
});

describe('a page the worker calculates', () => {
  const rawOf = (a: string) =>
    prepareModel(
      {
        header: true,
        columnIds: ['a', 'b'],
        texts: [
          ['A', 'B'],
          [a, '=A1+1'],
          ['2', '=A2+1'],
        ],
      },
      EMPTY_SMART,
      EN_US,
    ).raw;

  /** A worker that answers only when told, and a member whose cells change between refreshes. */
  function heldPage() {
    const requests: Parameters<WorkerLike['postMessage']>[0][] = [];
    let worker: WorkerLike | null = null;
    const book = new PageBook({
      threshold: 3,
      spawn: () => {
        worker = { onmessage: null, postMessage: (request) => requests.push(request), terminate: () => {} };
        return worker;
      },
    });
    const state = { raw: rawOf('1') };
    const got: { busy: boolean; value: unknown; raw: Table }[] = [];
    const busy: boolean[] = [];
    const member = {
      element: { compareDocumentPosition: () => 0 } as unknown as Element,
      raw: () => state.raw,
      calculated: (table: Table, isBusy: boolean, raw: Table) =>
        got.push({ busy: isBusy, value: table.rows[0].cells[1].value, raw }),
      working: (on: boolean) => busy.push(on),
    };
    book.join(member);
    const reply = (at: number) => worker!.onmessage?.({ data: respond(requests[at]) });
    return { book, member, state, requests, got, busy, reply };
  }

  it('sends the newest cells once the job in flight answers, not one job per keystroke', async () => {
    const page = heldPage();
    page.book.refresh();
    // Four keystrokes while the worker runs: none of them posts a job.
    for (const typed of ['10', '20', '30', '40']) {
      page.state.raw = rawOf(typed);
      page.book.refresh();
    }
    expect(page.requests).toHaveLength(1);
    page.reply(0);
    // The answer for 1 is dropped, and the cells as they are now go in one job.
    await vi.waitFor(() => expect(page.requests).toHaveLength(2));
    expect(page.requests[1].tables[0].rows[0].cells[0].value).toBe(40);
    expect(page.busy).toEqual([true]);
    page.reply(1);
    // 40 + 1 = 41, from the newest cells, given with the table it was calculated from.
    await vi.waitFor(() => expect(page.got).toHaveLength(1));
    expect(page.got).toEqual([{ busy: false, value: 41, raw: page.state.raw }]);
    expect(page.busy).toEqual([true, false]);
    page.book.leave(page.member);
  });

  it('keeps the answer of the job in flight when the cells go back to what it calculates', async () => {
    const page = heldPage();
    const first = page.state.raw;
    page.book.refresh();
    page.state.raw = rawOf('9');
    page.book.refresh();
    page.state.raw = first;
    page.book.refresh();
    page.reply(0);
    await vi.waitFor(() => expect(page.got).toHaveLength(1));
    expect(page.got[0]).toEqual({ busy: false, value: 2, raw: first });
    expect(page.requests).toHaveLength(1);
    page.book.leave(page.member);
  });

  it('says whether an edit sends the page to the worker without preparing the edited table', () => {
    const page = heldPage();
    const other = { ...page.member, raw: () => rawOf('5') };
    const edited = {
      ...page.member,
      raw: (): Table => {
        throw new Error('the edited table is not prepared');
      },
    };
    const book = new PageBook({ threshold: 10 });
    book.join(other);
    book.join(edited);
    // The other table holds 2 rows of 2 cells: 4 + 6 is not over 10, 4 + 7 is.
    expect(book.overThreshold(edited, 6)).toBe(false);
    expect(book.overThreshold(edited, 7)).toBe(true);
    page.book.leave(page.member);
  });
});

describe('the settings a file gives', () => {
  const grid: Grid = { header: true, columnIds: ['a'], texts: [['A'], ['1']] };

  it('keeps a bounded pass count and a finite change, and drops the rest', () => {
    const iterate = (value: unknown) =>
      prepareModel(grid, EMPTY_SMART, EN_US, { table: { iterate: value } } as unknown as Sheet).raw.iterate;
    expect(iterate({ max: 50, change: 0.01 })).toEqual({ max: 50, change: 0.01 });
    // Excel documents 32,767 as the most passes.
    expect(iterate({ max: 32_767, change: 0 })).toEqual({ max: 32_767, change: 0 });
    expect(iterate({ max: 32_768, change: 0.01 })).toBeUndefined();
    expect(iterate({ max: 1e12, change: 0.01 })).toBeUndefined();
    expect(iterate({ max: 2.5, change: 0.01 })).toBeUndefined();
    expect(iterate({ max: 0, change: 0.01 })).toBeUndefined();
    expect(iterate({ max: 50, change: Number.NaN })).toBeUndefined();
    expect(iterate({ max: 50, change: -1 })).toBeUndefined();
    expect(iterate({ max: 50, change: Number.POSITIVE_INFINITY })).toBeUndefined();
  });

  it('reads a version newer than the engine knows as the newest it knows', () => {
    const version = (v: unknown) => prepareModel(grid, EMPTY_SMART, EN_US, { v } as unknown as Sheet).raw.sheetVersion;
    expect(version(1)).toBe(1);
    expect(version(99)).toBe(1);
    expect(version(0)).toBeUndefined();
  });

  it('takes the tooltip words of every error from the strings files', () => {
    const strings = smartStrings.table.errorWords;
    for (const code of Object.keys(strings) as (keyof typeof strings)[]) {
      expect(errorLabel(code).words).toBe(strings[code]);
    }
    expect(strings.DIV0).toBe('Divide by 0');
  });
});

describe('sorting through merged cells', () => {
  it('refuses to sort rows that hold a cell merged across rows, and says so', async () => {
    const sheet = {
      merges: {
        m1: { from: ['row1', 'item'], to: ['row2', 'item'] },
        m2: { from: ['row3', 'qty'], to: ['row3', 'price'] },
      },
    };
    const table = fake(TEXT, undefined, undefined, EMPTY_SMART, sheet);
    expect(await sortColumn(table.inst, 2, true)).toBe(false);
    expect(column(table.data(), 0)).toEqual(['Pen', 'Ink', 'Pad']);
    expect(table.says()).toEqual(['Cannot sort: the range has cells merged across rows.']);
  });
});
