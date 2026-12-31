// The block layer keeps a block as it was when the page opened. Moving a block, replacing in it, or cutting it must
// work from what the block holds now.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startUpSettled } from '../../../boot/startUp';
import type { PagesClient } from '../../../platform/types';
import { newTableData } from '../../../editor/table/mapping';
import type { TableData } from '../../../editor/schema/specs';
import type { BlockJson, Edit } from '../../../services/pages/types';
import { toastStore } from '../../../state/toasts';
// eslint-disable-next-line opennote/feature-boundaries -- the test runs the search pane's own replace
import { applyReplace } from '../../search/replace/apply';
import { shownReplaceTarget } from '../find/replaceTarget';
import { createPanelInner } from '../panels/panelBlock';
import type { PanelKind, PanelProps } from '../panels/kinds';
import { pageText } from '../qol/pageText';
import { blockRenderers } from '../registries';
import { lazyBlockView, whenViewReady } from '../tables/lazyView';
import { textPageFixture } from '../test/fixtures';
import { cleanupPages, renderPage } from '../test/harness';
import type { PageHarness } from '../test/harness';
import '../register';

const TEXT = '01k6f0000000000000000t0001';
const OTHER = '01k6f0000000000000000t0002';
const PANEL_TYPE = 'ext:org.test/moved';

let props: PanelProps | null = null;
const kind = {
  load: async () => ({
    mount: (_container: HTMLElement, first: PanelProps) => {
      props = first;
      return { update: (next: PanelProps) => (props = next), destroy: () => undefined };
    },
  }),
} as unknown as PanelKind;
blockRenderers.register({
  id: 'test.moved',
  types: [PANEL_TYPE],
  priority: 1,
  create: (block, ctx) =>
    lazyBlockView(
      block,
      ctx,
      async () => ({ createInner: (wrapper, current, context) => createPanelInner(wrapper, current, context, kind) }),
      'Test panel',
    ),
});

afterEach(async () => {
  // A table's extras load after its editor shows, and need the page until they are ready.
  await startUpSettled();
  await cleanupPages();
  toastStore.set({ current: null, queue: [] });
  props = null;
});

function tableData(): TableData {
  const data = newTableData(2, 2, true);
  const words = [
    ['Stage', 'Notes'],
    ['Here', 'b'],
  ];
  data.rows.forEach((row, r) =>
    data.columns.forEach((column, c) => (row.cells[column.id] = { markdown: words[r][c] })),
  );
  return data;
}

async function pageWith(extra: Pick<BlockJson, 'type' | 'data' | 'lock'>): Promise<PageHarness> {
  const fixture = textPageFixture('a');
  const at = fixture.page.blocks[0].created;
  fixture.page.blocks.push({ id: OTHER, order: 'a1', created: at, modified: at, ...extra });
  const page = await renderPage({ fixture, flags: { 'page.tables': true } });
  await whenViewReady(page.wrapper(OTHER));
  return page;
}

const tablePage = (data: TableData) => pageWith({ type: 'table', data: data as unknown as Record<string, unknown> });

const move = (page: PageHarness, block: string) =>
  page.mounted.objects.commitFrames(new Map([[block, { x: 40, y: 200 }]]));

/** The last cell's text in the rows last sent. */
function lastCell(page: PageHarness, data: TableData): string | undefined {
  const edits = page.sent().flatMap((batch) => batch.edits) as Edit[];
  const rows = edits.flatMap((edit) => (edit.edit === 'patchBlock' && edit.data?.rows ? [edit.data.rows] : []));
  return (rows.at(-1) as TableData['rows'] | undefined)?.at(-1)?.cells[data.columns[1].id].markdown;
}

function cut(page: PageHarness, block: string): DataTransfer {
  page.mounted.objects.select([block], { focus: true });
  const data = new DataTransfer();
  page
    .wrapper(block)
    .dispatchEvent(new ClipboardEvent('cut', { clipboardData: data, bubbles: true, cancelable: true }));
  return data;
}

describe('a moved block', () => {
  it('keeps what a panel patched', async () => {
    const page = await pageWith({ type: PANEL_TYPE, data: { items: 'starter' } });
    await vi.waitFor(() => expect(props).not.toBeNull());
    props!.patch({ items: 'mine' });
    move(page, OTHER);
    expect(props!.data).toEqual({ items: 'mine' });
    props!.patch({ more: 1 });
    expect(props!.data).toEqual({ items: 'mine', more: 1 });
  });

  it('keeps the cells typed in a table', async () => {
    const data = tableData();
    const page = await tablePage(data);
    await page.type(OTHER, '!');
    move(page, OTHER);
    await page.type(OTHER, '?');
    expect(lastCell(page, data)).toBe('b!?');
  });

  it('keeps the text of a box whose editor closed', async () => {
    const page = await renderPage({ fixture: textPageFixture('a') });
    await page.type(TEXT, ' one');
    page.mounted.pool.reload(TEXT);
    expect(page.mounted.pool.editor(TEXT)).toBeNull();
    move(page, TEXT);
    expect(page.editRoot(TEXT).textContent).toBe('a one');
    await page.type(TEXT, ' two');
    expect(page.markdown(TEXT)).toBe('a one two');
  });
});

describe('Replace on the open page', () => {
  it('keeps a cell typed next to the replaced one', async () => {
    const data = tableData();
    const page = await tablePage(data);
    await page.type(OTHER, '!');
    const field = { kind: 'cell' as const, row: data.rows[1].id, column: data.columns[0].id };
    const place = { id: 'm1', page: page.page.id, pageTitle: 'Notes', block: OTHER, blockType: 'table', field };
    const match = { ...place, start: 0, end: 4, before: '', found: 'Here', after: '' };
    const done = await applyReplace({} as PagesClient, [match], 'Gone', shownReplaceTarget());
    expect(done.matches).toBe(1);
    expect(lastCell(page, data)).toBe('b!');
  });
});

describe('what reads the page', () => {
  it('counts the words typed in a table since the page opened', async () => {
    const page = await tablePage(tableData());
    await page.type(OTHER, ' more');
    expect(pageText(page.mounted)).toContain('b more');
  });

  it('empties the last text box when it was typed in and closed', async () => {
    const page = await renderPage({ fixture: textPageFixture('') });
    await page.type(TEXT, 'typed');
    page.mounted.pool.reload(TEXT);
    page.mounted.objects.select([TEXT], { focus: true });
    page.mounted.objects.command('delete');
    await vi.waitFor(() => expect(page.sent().at(-1)?.edits).toEqual([{ edit: 'setText', block: TEXT, markdown: '' }]));
  });
});

describe('Cut', () => {
  it('copies a text box with no editor with its formatting', async () => {
    const page = await renderPage({ fixture: textPageFixture('some **bold**') });
    expect(page.mounted.pool.editor(TEXT)).toBeNull();
    const data = cut(page, TEXT);
    expect(data.getData('text/plain')).toBe('some **bold**');
    expect(data.getData('text/html')).toContain('<strong>bold</strong>');
  });

  it('leaves a table on the page and says why', async () => {
    const page = await tablePage(tableData());
    cut(page, OTHER);
    expect(page.mounted.layer.block(OTHER)).not.toBeNull();
    expect(toastStore.get().current?.message).toContain('Nothing was removed.');
  });

  it('leaves a locked block on the page', async () => {
    const page = await pageWith({ type: 'text', data: { markdown: 'pinned' }, lock: 'all' });
    cut(page, OTHER);
    expect(page.mounted.layer.block(OTHER)).not.toBeNull();
    expect(page.sent().flatMap((batch) => batch.edits)).toEqual([]);
  });
});
