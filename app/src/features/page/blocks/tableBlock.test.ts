// @vitest-environment jsdom
// The table block on the page (PLAN.md section 10.5). It shows a named <table> at once.
// Cell typing reaches the core as a patch of the rows, and Tab and Enter behave as in a table.
// Every table command keeps each row's cells in the first row's column order. New rows and columns get fresh IDs,
// and a moved row keeps its own.
// checks-disable-file modifiability: one describe block per feature
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Editor } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { executeCommand } from '../../../commands/registry';
import type { TableData } from '../../../editor/schema/specs';
import { readBrowserSelection } from '../../../editor/keySelection';
import { newTableData } from '../../../editor/table/mapping';
import type { BlockJson, Edit } from '../../../services/pages/types';
import type { PageCommandId } from '../keys';
import { textPageFixture } from '../test/fixtures';
import { cleanupPages, renderPage } from '../test/harness';
import type { PageHarness } from '../test/harness';
import { currentTable } from '../tables/current';
import { tableExtras } from '../tables/extras';
import type { TableExtraHost } from '../tables/extras';
import { whenViewReady } from '../tables/lazyView';
import { tableHandleOf } from './tableBlock';
import '../register';

// React schedules its last renders on the next turn of the event loop. Let them run while jsdom is still there, so
// none lands after the environment is gone and throws in the next file that runs in the same worker.
afterEach(async () => {
  await cleanupPages();
  for (let turn = 0; turn < 3; turn++) await new Promise((done) => setImmediate(done));
});

// jsdom has no layout, and ProseMirror measures a Range when it scrolls the caret into view.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const TABLE = '01k6f0000000000000000t0002';
const SECOND = '01k6f0000000000000000t0003';

function tableData(): TableData {
  const data = newTableData(3, 3, true);
  const words = [
    ['Stage', 'Where it happens', 'Notes'],
    ['One', 'Here', 'a'],
    ['Two', 'There', 'b'],
  ];
  data.rows.forEach((row, r) =>
    data.columns.forEach((column, c) => (row.cells[column.id] = { markdown: words[r][c] })),
  );
  return data;
}

async function tablePage(
  data: TableData = tableData(),
  flags: Record<string, boolean> = {},
  second?: TableData,
): Promise<{ page: PageHarness; editor: Editor }> {
  const fixture = textPageFixture('Before the table');
  const at = fixture.page.blocks[0].created;
  const block: BlockJson = {
    id: TABLE,
    type: 'table',
    order: 'a1',
    created: at,
    modified: at,
    data: data as unknown as Record<string, unknown>,
  };
  fixture.page.blocks.push(block);
  if (second)
    fixture.page.blocks.push({
      ...block,
      id: SECOND,
      order: 'a2',
      data: second as unknown as Record<string, unknown>,
    });
  const page = await renderPage({ fixture, flags: { 'page.tables': true, ...flags } });
  await whenViewReady(page.wrapper(TABLE));
  if (second) await whenViewReady(page.wrapper(SECOND));
  const editor = page.mounted.pool.mount(TABLE, { kind: 'start' }, 'target');
  if (!editor) throw new Error('The table has no editor.');
  editor.commands.focus('start');
  return { page, editor };
}

/** A key press through the editor's key handlers, as a real keydown reaches them. */
function press(editor: Editor, key: string, shiftKey = false): void {
  const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
  editor.view.someProp('handleKeyDown', (handle) => handle(editor.view, event));
}

/** The table data the core holds: the fixture's, with every patch sent since applied. */
function held(page: PageHarness, initial: TableData): TableData {
  let data: TableData = structuredClone(initial);
  for (const edit of page.sent().flatMap((batch) => batch.edits) as Edit[]) {
    if (edit.edit === 'patchBlock' && edit.block === TABLE) data = { ...data, ...(edit.data as Partial<TableData>) };
  }
  return data;
}

function expectWhole(data: TableData): void {
  const ids = data.columns.map((column) => column.id);
  for (const row of data.rows) expect(Object.keys(row.cells)).toEqual(ids);
  expect(new Set(ids).size).toBe(ids.length);
  expect(new Set(data.rows.map((row) => row.id)).size).toBe(data.rows.length);
}

describe('the table block', () => {
  it('shows a real table named by its header cells', async () => {
    const { page } = await tablePage();
    const wrapper = page.wrapper(TABLE);
    expect(wrapper.getAttribute('aria-label')).toBe('Table: Stage, Where it happens, Notes');
    const headers = [...wrapper.querySelectorAll('th')];
    expect(headers.map((th) => th.textContent)).toEqual(['Stage', 'Where it happens', 'Notes']);
    expect(headers.every((th) => th.getAttribute('scope') === 'col')).toBe(true);
  });

  it('sends cell typing as a patch of the rows, coalesced as typing', async () => {
    const data = tableData();
    const { page } = await tablePage(data);
    await page.type(TABLE, '!');
    const last = page.sent().at(-1)!;
    // Typing groups by cell: the target is the table, the row, and the column.
    const cell: unknown = expect.stringMatching(new RegExp(`^${TABLE}/[^/]+/[^/]+$`));
    expect(last.coalesce).toEqual({ kind: 'typing', target: cell });
    expect(last.edits[0]).toMatchObject({ edit: 'patchBlock', block: TABLE });
    const after = held(page, data);
    const lastRow = after.rows.at(-1)!;
    expect(lastRow.cells[after.columns[2].id].markdown).toBe('b!');
    expect(lastRow.id).toBe(data.rows[2].id);
  });

  it('moves between cells with Tab and adds a row from the last cell', async () => {
    const data = tableData();
    const { page, editor } = await tablePage(data);
    press(editor, 'Tab');
    expect(editor.state.selection.$head.parent.textContent).toBe('Where it happens');
    press(editor, 'Tab', true);
    expect(editor.state.selection.$head.parent.textContent).toBe('Stage');
    page.mounted.pool.mount(TABLE, { kind: 'end' }, 'target');
    press(editor, 'Tab');
    expect(editor.state.doc.firstChild!.childCount).toBe(4);
    await page.mounted.sync.flushAll('timer');
    const after = held(page, data);
    expect(after.rows).toHaveLength(4);
    expectWhole(after);
  });

  it('breaks the line inside a cell on Enter and Shift+Enter', async () => {
    const { editor } = await tablePage();
    press(editor, 'Enter');
    press(editor, 'Enter', true);
    const table = editor.state.doc.firstChild!;
    expect(table.childCount).toBe(3);
    const cell = table.firstChild!.firstChild!;
    expect(cell.childCount).toBe(1);
    const breaks = cell.firstChild!.content.content.filter((node) => node.type.name === 'hardBreak');
    expect(breaks).toHaveLength(2);
  });
});

describe('table commands', () => {
  const run = async (id: PageCommandId) => expect(await executeCommand(id), `${id} ran`).toBe(true);

  it('adds rows and columns with fresh IDs, in the first row column order', async () => {
    const data = tableData();
    const { page } = await tablePage(data);
    for (const id of ['table.rowBelow', 'table.rowAbove', 'table.columnRight', 'table.columnLeft'] as const) {
      await run(id);
    }
    const after = held(page, data);
    expect(after.rows).toHaveLength(5);
    expect(after.columns).toHaveLength(5);
    expectWhole(after);
    const old = new Set([...data.rows.map((row) => row.id), ...data.columns.map((column) => column.id)]);
    const fresh = [...after.rows.map((row) => row.id), ...after.columns.map((column) => column.id)].filter(
      (id) => !old.has(id),
    );
    expect(fresh).toHaveLength(4);
  });

  it('moves a row and keeps its ID', async () => {
    const data = tableData();
    const { page } = await tablePage(data);
    page.mounted.pool.mount(TABLE, { kind: 'end' }, 'target');
    await run('table.moveRowUp');
    const after = held(page, data);
    expect(after.rows.map((row) => row.id)).toEqual([data.rows[0].id, data.rows[2].id, data.rows[1].id]);
  });

  it('deletes a row and a column, and turns the header row off', async () => {
    const data = tableData();
    const { page } = await tablePage(data);
    page.mounted.pool.mount(TABLE, { kind: 'end' }, 'target');
    await run('table.deleteRow');
    await run('table.deleteColumn');
    await run('table.headerRow');
    const after = held(page, data);
    expect(after.rows).toHaveLength(2);
    expect(after.columns.map((column) => column.id)).toEqual([data.columns[0].id, data.columns[1].id]);
    expect(after.header).toBe(false);
    expectWhole(after);
    expect(page.wrapper(TABLE).querySelector('th')).toBeNull();
  });

  it('sets a column width through the table handle', async () => {
    const data = tableData();
    const { page } = await tablePage(data);
    expect(await currentTable.get()!.run({ op: 'columnWidth', width: 240 })).toBe(true);
    expect(held(page, data).columns[0].width).toBe(240);
  });

  it('opens the column width field and selects the table', async () => {
    const { editor } = await tablePage();
    await run('table.columnWidth');
    await vi.waitFor(() => expect(document.querySelector('input')).not.toBeNull());
    await run('table.select');
    expect(editor.state.selection).toBeInstanceOf(CellSelection);
  });

  it('deletes the table as one block', async () => {
    const { page } = await tablePage();
    await run('table.deleteTable');
    expect(page.sent().at(-1)!.edits).toEqual([{ edit: 'deleteBlocks', blocks: [TABLE] }]);
    expect(page.mounted.layer.view(TABLE)).toBeNull();
  });

  it('inserts a 3 by 3 table with a header row after the text', async () => {
    const fixture = textPageFixture('First\n\nSecond');
    const text = fixture.page.blocks[0].id;
    const page = await renderPage({ fixture, flags: { 'page.tables': true } });
    page.mounted.pool.mount(text, { kind: 'start' }, 'target');
    await run('insert.table');
    const edits = page.sent().at(-1)!.edits;
    expect(edits.map((edit) => edit.edit)).toEqual(['setText', 'insertBlock', 'insertBlock']);
    const inserted = edits[1] as Extract<Edit, { edit: 'insertBlock' }>;
    const data = inserted.block.data as unknown as TableData;
    expect([data.columns.length, data.rows.length, data.header]).toEqual([3, 3, true]);
    expect(page.markdown(text)).toBe('First');
  });
});

describe('a table that reads another', () => {
  it('keeps what was just typed in it when a row is added to the other', async () => {
    const reader = tableData();
    reader.rows[1].cells[reader.columns[0].id] = { markdown: '=Table1!A1' };
    const { page, editor } = await tablePage(tableData(), {}, reader);
    page.mounted.pool.mount(SECOND, { kind: 'end' }, 'target')!.commands.insertContent('!');
    expect(await tableHandleOf(editor)!.run({ op: 'rowBelow' })).toBe(true);
    await page.mounted.sync.flushAll('timer');
    const stored = page.service.held(page.page.id)!.blocks.find((block) => block.id === SECOND)!;
    const rows = (stored.data as unknown as TableData).rows;
    expect(rows[1].cells[reader.columns[0].id].markdown).toBe(String.raw`\=Table1!A2`);
    expect(rows[2].cells[reader.columns[2].id].markdown).toBe('b!');
  });
});

describe('table extras', () => {
  it("keeps one edit's formats beside another extra's formula results", async () => {
    let writer: TableExtraHost | undefined;
    const stop = tableExtras.register({
      id: 'test.values',
      attach: (host) => {
        writer = host;
        const withEdit = () => ({ sheet: { values: { r: { c: 1 } } } });
        return { update: () => {}, destroy: () => {}, withEdit };
      },
    });
    try {
      const { page } = await tablePage();
      await vi.waitFor(() => expect(writer).toBeDefined());
      await writer!.patch({ sheet: { styles: { s1: { fmt: 'first' } } } });
      expect(page.sent().at(-1)!.edits[0]).toMatchObject({
        data: { sheet: { styles: { s1: { fmt: 'first' } }, values: { r: { c: 1 } } } },
      });
    } finally {
      stop();
    }
  });

  it('reports an extra that fails, but not one that loads after its table is gone', async () => {
    const fail: ((error: Error) => void)[] = [];
    const attach = () => new Promise<never>((_, reject) => fail.push(reject));
    const stop = [
      tableExtras.register({ id: 'test.early', attach }),
      tableExtras.register({ id: 'test.late', attach }),
    ];
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failures = () => logged.mock.calls.filter(([text]) => text === 'table extra failed').map(([, id]) => id);
    try {
      const { page } = await tablePage();
      await vi.waitFor(() => expect(fail).toHaveLength(2));
      fail[0](new Error('early'));
      await vi.waitFor(() => expect(failures()).toEqual(['test.early']));
      await page.destroy();
      fail[1](new Error('late'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(failures()).toEqual(['test.early']);
    } finally {
      logged.mockRestore();
      stop.forEach((undo) => undo());
    }
  });

  it('tells every extra about the data an extra wrote, so a second extra plans from it', async () => {
    let writer: TableExtraHost | undefined;
    const seen: unknown[] = [];
    const stop = [
      tableExtras.register({
        id: 'test.writer',
        attach: (host) => {
          writer = host;
          return { update: () => {}, destroy: () => {} };
        },
      }),
      tableExtras.register({
        id: 'test.reader',
        attach: () => ({ update: (block) => seen.push(block.data), destroy: () => {} }),
      }),
    ];
    try {
      await tablePage();
      await vi.waitFor(() => expect(writer).toBeDefined());
      await writer!.patch({ sheet: { styles: { s1: { fmt: 'first' } } } });
      expect(seen.at(-1)).toMatchObject({ sheet: { styles: { s1: { fmt: 'first' } } } });
      expect(writer!.data().sheet).toEqual({ styles: { s1: { fmt: 'first' } } });
      // A second write merges into the first, as the core does.
      await writer!.patch({ sheet: { styles: { s2: { fmt: 'second' } } } });
      expect(writer!.data().sheet).toEqual({ styles: { s1: { fmt: 'first' }, s2: { fmt: 'second' } } });
    } finally {
      stop.forEach((undo) => undo());
    }
  });

  it('tells each extra once per write, with the smart extra attached, so no extra writes in a loop', async () => {
    let writer: TableExtraHost | undefined;
    let updates = 0;
    const stop = [
      tableExtras.register({
        id: 'test.writer',
        attach: (host) => {
          writer = host;
          return { update: () => {}, destroy: () => {} };
        },
      }),
      tableExtras.register({
        id: 'test.counter',
        attach: () => ({ update: () => void updates++, destroy: () => {} }),
      }),
    ];
    try {
      const { editor } = await tablePage();
      await vi.waitFor(() => expect(writer).toBeDefined());
      const before = updates;
      await writer!.patch({ smart: { filters: [] } });
      await writer!.patch({ sheet: { styles: { s1: { fmt: 'first' } } } });
      // The page's own smart extra receives these writes too. A write of its own would show as a third update.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(updates - before).toBe(2);
      expect(editor.isDestroyed).toBe(false);
    } finally {
      stop.forEach((undo) => undo());
    }
  });
});

describe('a click the editor has not read yet', () => {
  afterEach(() => vi.useRealTimers());

  // A click moves the browser's selection at once. The event that tells the editor comes in a later task.
  const click = (editor: Editor, row: number, column: number) => {
    const cell = editor.view.dom.querySelectorAll('tr')[row].querySelectorAll('td, th')[column];
    document.getSelection()!.collapse(cell.querySelector('p') ?? cell, 0);
  };
  const caret = ({ state }: Editor) => [state.selection.$from.index(1), state.selection.$from.index(2)];

  it('is kept when formula results arrive', { timeout: 30_000 }, async () => {
    // The code that calculates can take longer to load than waitFor waits.
    await import('../../tables');
    const { editor } = await tablePage();
    const results = () =>
      [...editor.view.dom.querySelectorAll<HTMLElement>('[data-shown]')].map((c) => c.dataset.shown);
    const enter = (row: number, column: number, text: string) => {
      click(editor, row, column);
      readBrowserSelection(editor.view);
      const { $from } = editor.state.selection;
      editor.view.dispatch(editor.state.tr.insertText(text, $from.start(), $from.end()));
    };
    enter(1, 1, '=1+1');
    // Not the first cell: just after focus, ProseMirror takes a move there without a press for the browser's reset.
    click(editor, 2, 0);
    readBrowserSelection(editor.view);
    await vi.waitFor(() => expect(results()).toEqual(['2']));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    enter(1, 2, '=2+2');
    click(editor, 2, 2);
    vi.advanceTimersByTime(200);
    expect(caret(editor)).toEqual([2, 2]);
    expect(results()).toEqual(['2', '4']);
  });

  it('is kept when a tool of the table adds its plugin', async () => {
    const { editor } = await tablePage();
    const mark = ({ doc }: Editor['state']) =>
      DecorationSet.create(doc, [Decoration.node(0, doc.content.size, { class: 'added' })]);
    click(editor, 2, 2);
    editor.registerPlugin(new Plugin({ props: { decorations: mark } }));
    expect(editor.view.dom.querySelector('.added')).not.toBeNull();
    expect(caret(editor)).toEqual([2, 2]);
  });

  it('is kept when new data arrives', async () => {
    const { page, editor } = await tablePage();
    const block = page.service.held(page.page.id)!.blocks.find((one) => one.id === TABLE)!;
    const next = structuredClone(block.data) as unknown as TableData;
    next.rows[1].cells[next.columns[0].id] = { markdown: 'New' };
    click(editor, 2, 2);
    page.mounted.layer.view(TABLE)!.update({ ...block, data: next as unknown as Record<string, unknown> });
    expect(editor.view.dom.textContent).toContain('New');
    expect(caret(editor)).toEqual([2, 2]);
  });
});

describe('table size edges and the structure flag', () => {
  it('has no row edges while tables.structureUi is off', async () => {
    const { page } = await tablePage(tableData(), { 'tables.structureUi': false });
    expect(page.wrapper(TABLE).querySelectorAll('[data-row]').length).toBe(0);
  });
  it('has the row edge while tables.structureUi is on', async () => {
    const { page } = await tablePage(tableData(), { 'tables.structureUi': true });
    expect(page.wrapper(TABLE).querySelectorAll('[data-row]').length).toBe(1);
  });

  // Walk 12 T3-E07-1: after a drag widened column 1, the later edges stayed where they were and covered cells.
  it('moves every column edge onto its border after a drag', async () => {
    const data = tableData();
    const { page } = await tablePage(data);
    const edges = () =>
      [...page.wrapper(TABLE).querySelectorAll<HTMLElement>('[data-column]')].map((edge) =>
        Number.parseFloat(edge.style.insetInlineStart),
      );
    const borders = (columns: TableData['columns']) =>
      columns.map((_, i) => columns.slice(0, i + 1).reduce((sum, column) => sum + column.width, 0));
    expect(edges()).toEqual(borders(data.columns));
    const first = page.wrapper(TABLE).querySelector<HTMLElement>('[data-column="0"]')!;
    first.setPointerCapture = () => {};
    const pointer = (type: string, clientX: number) => {
      const event = new MouseEvent(type, { button: 0, clientX, bubbles: true, cancelable: true });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      first.dispatchEvent(event);
    };
    pointer('pointerdown', 300);
    pointer('pointermove', 400);
    pointer('pointerup', 400);
    const widths = [...page.wrapper(TABLE).querySelectorAll('col')].map((col) => Number.parseFloat(col.style.width));
    expect(widths[0]).toBe(data.columns[0].width + 100);
    expect(edges()).toEqual(borders(widths.map((width) => ({ ...data.columns[0], width }))));
  });
});
