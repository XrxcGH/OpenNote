// The table block (ARCHITECTURE.md section 13; owner: WP6). It shows a real <table> at once, then edits it in a
// table editor through the pool. Cell typing syncs through attachTableSync as a patch of the rows, flushed like
// text. A command that changes the table's shape changes its data first. It then sends its own patch and replaces
// the editor's document, so IDs follow rows and columns. Arrow keys leave a flowing table at its edges.
import { startUp } from '../../../boot/startUp';
import type { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { CellSelection } from '@tiptap/pm/tables';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { commandContext } from '../../../commands/registry';
import { menuItemsFor } from '../../../commands/menus';
import {
  applyTableOp,
  canApply,
  cellAt,
  cellTextPos,
  fitAddedColumn,
  isStructureOp,
  withSelectionBox,
} from '../../../editor/commands/tables';
import type { CellAt, TableBook, TableChange, TableOp } from '../../../editor/commands/tables';
import { createBlockEditor } from '../../../editor/extensions/kit';
import { readBrowserSelection } from '../../../editor/keySelection';
import { META_REMOTE } from '../../../editor/meta';
import { renderStatic, staticOptions } from '../../../editor/schema/dom';
import type { TableData } from '../../../editor/schema/specs';
import { docToTableData, normalizeTableData, sameTableData, tableDataToDoc } from '../../../editor/table/mapping';
import { spansOf } from '../../../editor/table/spans';
import { tableName } from '../../../editor/table/tableKit';
import type { BlockJson } from '../../../services/pages/types';
import { t } from '../../../strings/t';
import type { MessageKey } from '../../../strings/t';
import { setAttr, toggleAttr } from '../../../ui/domWrites';
import { confirm, openMenu } from '../../../ui';
import { shownLayer } from '../mount';
import type { StaticPool } from '../pool/pool';
import { blockLaidOut } from '../seams/geometry';
import { acceptRemoteText, attachTableSync } from '../sync';
import type { TableSyncHandle } from '../sync';
import { applyMergePatch, composeMergePatch } from '../../../platform/mergePatch';
import { domFitInputs } from '../tables/fitInputs';
import { loadSheetApi, sheetApi } from '../tables/lazySheet';
import { tableExtras } from '../tables/extras';
import type { TableExtraHandle, TableExtraHost } from '../tables/extras';
import { currentTable } from '../tables/current';
import type { TableHandle } from '../tables/current';
import type { InnerView } from '../tables/lazyView';
import { attachColumnHandles } from '../tables/columnResize';
import { attachRowHandles } from '../tables/rowResize';
import { staticDocOf } from '../tables/virtual/rows';
import '../tables/virtual/register';
import '../tables/commands';
import { TableToolbar } from '../tables/TableToolbar';
import tableStyles from '../tables/tables.module.css';
import styles from './blocks.module.css';
import { placeBlock } from './textBlock';
import type { BlockRenderContext } from './types';

const ANNOUNCE: Partial<Record<TableOp['op'], MessageKey>> = {
  rowAbove: 'tables.announce.rowAdded',
  rowBelow: 'tables.announce.rowAdded',
  columnLeft: 'tables.announce.columnAdded',
  columnRight: 'tables.announce.columnAdded',
  deleteRow: 'tables.announce.rowDeleted',
  deleteColumn: 'tables.announce.columnDeleted',
};

/** What a screen reader hears after a table command. */
function announcement(op: TableOp, change: TableChange): string {
  if (op.op === 'mergeCells' || op.op === 'unmergeCells' || op.op === 'splitCell')
    return t(`sheetMerge.announce.${op.op}` as MessageKey);
  if (isStructureOp(op)) return t(`sheetStructure.announce.${op.op}` as MessageKey);
  const key = ANNOUNCE[op.op];
  if (key) return t(key);
  if (op.op === 'headerRow') return t(change.data.header ? 'tables.announce.headerOn' : 'tables.announce.headerOff');
  if (op.op === 'columnWidth') return t('tables.announce.width', { width: op.width });
  return t('tables.announce.rowMoved', { position: (change.caret?.row ?? 0) + 1 });
}

const isFloating = (block: BlockJson) => block.frame?.x !== undefined && block.frame?.y !== undefined;

/** The flowing block before or after this one, by the page's order on screen. */
function flowingNeighbor(element: HTMLElement, direction: -1 | 1): HTMLElement | null {
  const step = (at: Element) => (direction < 0 ? at.previousElementSibling : at.nextElementSibling);
  for (let at = step(element); at; at = step(at)) {
    if (at instanceof HTMLElement && at.dataset.blockId && !at.classList.contains(styles.floating)) return at;
  }
  return null;
}

const DIRECTIONS: Record<string, -1 | 1> = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 };

/** The direction an arrow key leaves the table in, or 0 when the caret isn't at that edge. */
function leavingDirection(view: EditorView, event: KeyboardEvent): -1 | 0 | 1 {
  const direction = DIRECTIONS[event.key] ?? 0;
  if (!direction || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return 0;
  const at = cellAt(view.state);
  const table = view.state.doc.firstChild;
  if (!at || !table || !view.state.selection.empty) return 0;
  const lastRow = table.childCount - 1;
  const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
  const atEdge = vertical
    ? at.row === (direction < 0 ? 0 : lastRow)
    : direction < 0
      ? at.row === 0 && at.column === 0
      : at.row === lastRow && at.column === table.child(lastRow).childCount - 1;
  const side = vertical ? (direction < 0 ? 'up' : 'down') : direction < 0 ? 'left' : 'right';
  return atEdge && view.endOfTextblock(side) ? direction : 0;
}

/** The editors of mounted table blocks, so a test or the palette can find a table's handle. */
const handles = new WeakMap<Editor, TableHandle>();

export function tableHandleOf(editor: Editor): TableHandle | null {
  return handles.get(editor) ?? null;
}

class TableView implements InnerView {
  readonly editRoot: HTMLElement;
  readonly handle: TableHandle;
  private readonly scroller: HTMLElement;
  private readonly toolbarHost: HTMLElement;
  private readonly pool: Partial<StaticPool> & BlockRenderContext['pool'];
  private data: TableData;
  /** The data the page last handed over. A move or a lock hands the same again, which lacks what was typed since. */
  private given: BlockJson['data'];
  private editor: Editor | null = null;
  private sync: TableSyncHandle | null = null;
  private toolbar: Root | null = null;
  private widthOpen = false;
  private heightOpen = false;
  private extras: TableExtraHandle[] = [];
  /** The merged cells the table shows now, as JSON, to tell a merge from outside from no change. */
  private spanKey = '[]';
  private gone = false;
  private stopOverflow = () => {};
  private stopHandles = () => {};
  private stopActive = () => {};

  constructor(
    readonly element: HTMLElement,
    private current: BlockJson,
    private readonly ctx: BlockRenderContext,
  ) {
    this.data = normalizeTableData(current.data);
    this.given = current.data;
    this.pool = ctx.pool as Partial<StaticPool> & BlockRenderContext['pool'];
    element.classList.add(styles.block, tableStyles.wrapper);
    placeBlock(element, current);
    this.toolbarHost = element.appendChild(document.createElement('div'));
    this.scroller = element.appendChild(document.createElement('div'));
    this.scroller.className = tableStyles.scroller;
    this.editRoot = this.scroller.appendChild(document.createElement('div'));
    this.editRoot.className = `${styles.text} ${tableStyles.table}`;
    this.editRoot.dataset.scope = 'editor editor.table';
    this.handle = {
      block: current.id,
      can: (op) => canApply(this.data, this.caretCell(), this.boxed(op), this.sheetData(), this.book()),
      header: () => this.data.header,
      run: (op) => this.run(op),
      deleteTable: () => this.deleteTable(),
      selectAll: () => this.selectAll(),
      openColumnWidth: () => this.openColumnWidth(),
      openRowHeight: () => this.openRowHeight(),
    };
    this.watchOverflow();
    // Static first: the same DOM the editor will show, so nothing moves when it mounts.
    this.showStatic(this.docOf(this.data));
    this.mountEditor();
  }

  /** Marks the wrapper on each side where the table runs on past the column, for the soft edge (tables.module.css). */
  private watchOverflow(): void {
    const mark = () => {
      const { scrollLeft, scrollWidth, clientWidth } = this.scroller;
      const start = Math.abs(scrollLeft) > 1;
      const end = scrollWidth - clientWidth - Math.abs(scrollLeft) > 1;
      // Typing in a cell resizes the table: an unchanged edge is not marked again.
      toggleAttr(this.element, 'data-more-start', start);
      toggleAttr(this.element, 'data-more-end', end);
    };
    this.scroller.addEventListener('scroll', mark, { passive: true });
    if (typeof ResizeObserver === 'undefined') return;
    const sizes = new ResizeObserver(mark);
    sizes.observe(this.scroller);
    sizes.observe(this.editRoot);
    this.stopOverflow = () => sizes.disconnect();
  }

  private name(doc: PMNode): void {
    // Every key in a cell names the table again; most keys leave the name as it was.
    setAttr(this.element, 'aria-label', tableName(doc));
  }

  private showStatic(doc: PMNode): void {
    // A table of thousands of rows shows its first rows until the editor, made in the same task, draws the rest.
    const shown = this.editor || this.ctx.page.readOnly ? doc : staticDocOf(doc);
    renderStatic(shown, this.editRoot, undefined, staticOptions(this.ctx.host));
    this.editRoot.querySelectorAll('th').forEach((th) => th.setAttribute('scope', 'col'));
    this.editRoot.querySelector('table')?.setAttribute('aria-label', tableName(doc));
    this.name(doc);
  }

  private caretCell(): CellAt {
    return (this.editor && cellAt(this.editor.state)) || { row: 0, column: 0 };
  }

  /**
   * The table's document for `data`, with the merged cells `data.sheet` declares (ADR 0064). `extra` is the patch
   * of a change that is not stored yet, so a merge shows as soon as the command runs.
   */
  private docOf(
    data: TableData,
    schema?: Parameters<typeof tableDataToDoc>[1],
    extra?: Record<string, unknown>,
  ): PMNode {
    const spans = this.spansFor(data, extra);
    this.spanKey = JSON.stringify(spans);
    return tableDataToDoc(data, schema, spans);
  }

  private spansFor(data: TableData, extra?: Record<string, unknown>) {
    const base = { sheet: this.sheetData() };
    const next = extra ? applyMergePatch(base, extra) : base;
    return spansOf(data, next.sheet);
  }

  /** The data with the editor's latest typing. */
  private latest(): TableData {
    if (this.editor) this.data = docToTableData(this.editor.state.doc, this.data, this.ctx.cache);
    return this.data;
  }

  /** Shows `next` in the editor without sending it, with the caret in `caret`. */
  private show(next: TableData, caret: CellAt | null, extra?: Record<string, unknown>): void {
    const before = this.data.columns;
    this.data = next;
    const editor = this.editor;
    if (!editor) return this.showStatic(this.docOf(next, undefined, extra));
    // The edges sit on the column borders: a new width moves every edge after it (walk 12 T3-E07-1).
    const moved =
      before.length !== next.columns.length || before.some((column, i) => column.width !== next.columns[i].width);
    if (moved) this.placeHandles();
    const { state } = editor;
    const doc = this.docOf(next, editor.schema, extra);
    const tr = state.tr.replaceWith(0, state.doc.content.size, doc.content).setMeta(META_REMOTE, true);
    const pos = caret ? cellTextPos(tr.doc, caret) : null;
    if (pos !== null) tr.setSelection(TextSelection.create(tr.doc, pos));
    editor.view.dispatch(tr);
    this.name(editor.state.doc);
    blockLaidOut(this.current.id);
    this.renderToolbar();
  }

  /** `extra` with what the extras add to an edit that leaves the table as `data` (tables/extras.ts). */
  private withExtras(data: TableData, extra: Record<string, unknown> = {}): Record<string, unknown> {
    let out = extra;
    for (const handle of this.extras) {
      const more = handle.withEdit?.(data, out);
      // Both may patch `sheet` (formats and formula results), so the patches join at every level.
      if (more) out = composeMergePatch(out, more) as Record<string, unknown>;
    }
    return out;
  }

  private send(
    next: TableData,
    coalesce?: 'resize',
    extra: Record<string, unknown> = {},
    also: NonNullable<TableChange['also']> = [],
  ): Promise<unknown> {
    const { header, columns, rows } = next;
    const block = this.current.id;
    // The other tables show their change too, or their next typing sends their old rows over it.
    for (const one of also) {
      const other = this.ctx.blocks?.().find((candidate) => candidate.id === one.block);
      if (other) this.ctx.local?.({ ...other, data: applyMergePatch(other.data, one.data) });
    }
    return this.ctx.sync.send({
      edits: [
        { edit: 'patchBlock', block, data: { header, columns, rows, ...this.withExtras(next, extra) } },
        // The other tables whose formulas read this one follow in the same batch, so one undo brings both back.
        ...also.map((one) => ({ edit: 'patchBlock' as const, block: one.block, data: one.data })),
      ],
      ...(coalesce ? { coalesce: { kind: coalesce, target: block } } : {}),
    });
  }

  /** The table's `data.sheet` as the page holds it, for commands that read or adjust it. */
  private sheetData(): unknown {
    const data = this.current.data as { sheet?: unknown } | undefined;
    return data?.sheet;
  }

  /** The command with the cells a cell selection covers, for commands that act on a block. */
  private boxed(op: TableOp): TableOp {
    return withSelectionBox(op, this.editor?.state ?? null);
  }

  /** The page's tables: this one's name, and the other tables, whose references to this one follow a line change. */
  private book(): TableBook | undefined {
    const blocks = this.ctx.blocks?.();
    if (!blocks) return undefined;
    const tables = blocks.filter((block) => block.type === 'table');
    const index = tables.findIndex((block) => block.id === this.current.id);
    if (index < 0) return undefined;
    const api = sheetApi();
    const own = api?.tableName(api.readSheet(this.current.data));
    return {
      name: own ?? `Table${index + 1}`,
      others: tables
        .filter((block) => block.id !== this.current.id)
        .map((block) => ({ block: block.id, data: block.data })),
    };
  }

  /** Fit column width measures what the cells show, in the font they are drawn in, unless the command says more. */
  private async measured(op: TableOp): Promise<TableOp> {
    if (op.op !== 'fitColumns' || (op.measure && op.texts)) return op;
    const inputs = domFitInputs(this.editRoot, (await loadSheetApi()).canvasMeasure);
    return inputs ? { ...op, texts: op.texts ?? inputs.texts, measure: op.measure ?? inputs.measure } : op;
  }

  private async run(op: TableOp): Promise<boolean> {
    await loadSheetApi();
    // Other tables get the adjusted formulas as whole rows, so their own typing must be saved first, or it is lost.
    if (this.book()?.others.length) await this.ctx.sync.flushAll('command');
    else if (this.sync) await this.sync.flush('command');
    const before = this.latest();
    const applied = applyTableOp(
      before,
      this.caretCell(),
      await this.measured(this.boxed(op)),
      this.sheetData(),
      this.book(),
    );
    if (applied?.warn && !(await this.confirmLoss(applied.warn))) return false;
    if (!applied) {
      if (op.op === 'insertCells' || op.op === 'deleteCells')
        this.ctx.host.announce(t('sheetStructure.announce.mergeBlocked'));
      else if (op.op === 'mergeCells') this.ctx.host.announce(t('sheetMerge.announce.mergeBlocked'));
      else if (op.op === 'moveRowUp' || op.op === 'moveRowDown')
        this.ctx.host.announce(t('sheetMerge.announce.moveBlocked'));
      return false;
    }
    const adds = op.op === 'columnLeft' || op.op === 'columnRight';
    // The scroller is the page's width; its border takes a pixel on each side.
    const change = adds ? fitAddedColumn(before, applied, this.scroller.clientWidth - 2) : applied;
    this.show(change.data, change.caret, change.extra);
    // The block's data holds the new `data.sheet` from now on, so the next command reads merges this one wrote.
    if (change.extra) this.echo(change.extra);
    this.editor?.commands.focus();
    this.ctx.host.announce(announcement(op, change));
    await this.send(change.data, undefined, change.extra, change.also);
    return true;
  }

  /** Asks before a merge removes text, as Excel does. The change is one undo step, so Undo brings the text back. */
  private confirmLoss(warn: NonNullable<TableChange['warn']>): Promise<boolean> {
    return confirm({
      title: t('sheetMerge.warn.title'),
      body: t('sheetMerge.warn.body', { count: warn.lost }),
      confirmLabel: t('sheetMerge.warn.confirm'),
    });
  }

  private async deleteTable(): Promise<void> {
    if (this.sync) await this.sync.flush('command');
    const id = this.current.id;
    const before = flowingNeighbor(this.element, -1) ?? flowingNeighbor(this.element, 1);
    await this.ctx.sync.send({ edits: [{ edit: 'deleteBlocks', blocks: [id] }] });
    this.ctx.host.announce(t('tables.announce.tableDeleted'));
    shownLayer.get()?.remove(id);
    const next = before?.dataset.blockId;
    if (next && this.ctx.pool.mount(next, { kind: 'end' }, 'focus')) this.ctx.pool.editor(next)?.commands.focus('end');
    else before?.focus();
  }

  private selectAll(): void {
    const editor = this.editor;
    if (!editor) return;
    const { doc } = editor.state;
    const lastRow = doc.firstChild!.lastChild!;
    // From the first cell's start to the last cell's start.
    const head = doc.content.size - 2 - lastRow.lastChild!.nodeSize;
    editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(doc, 2, head)));
    editor.commands.focus();
    this.ctx.host.announce(t('tables.announce.selected'));
  }

  private openColumnWidth(): void {
    this.widthOpen = true;
    currentTable.set(this.handle);
    this.setCurrent(true);
  }

  private closeColumnWidth(width: number | null): void {
    this.widthOpen = false;
    this.renderToolbar();
    this.editor?.commands.focus();
    if (width !== null) void this.run({ op: 'columnWidth', width });
  }

  private openRowHeight(): void {
    void loadSheetApi().then(() => this.renderToolbar());
    this.heightOpen = true;
    currentTable.set(this.handle);
    this.setCurrent(true);
  }

  /** Applies the row height field's result to the rows the selection covers, or cancels with null. */
  private closeRowHeight(result: { height: number; exact: boolean } | null): void {
    this.heightOpen = false;
    this.renderToolbar();
    this.editor?.commands.focus();
    if (result) void this.run({ op: 'rowHeight', ...result });
  }

  /** The height set on the caret's row: what the row height field starts with. */
  private caretRowHeight(): { height: number | null; exact: boolean } {
    const row = this.data.rows[Math.min(this.caretCell().row, this.data.rows.length - 1)];
    const api = sheetApi();
    const set = row && api ? api.rowHeight(api.readSheet(this.current.data), row.id) : null;
    return { height: set?.height ?? null, exact: set?.exact ?? false };
  }

  private renderToolbar(): void {
    if (currentTable.get() !== this.handle && !this.widthOpen && !this.heightOpen) return;
    this.toolbar ??= createRoot(this.toolbarHost);
    const caret = this.caretCell();
    const columns = this.data.columns;
    this.toolbar.render(
      createElement(TableToolbar, {
        block: this.current.id,
        can: this.handle.can,
        header: this.data.header,
        run: (op: TableOp) => void this.run(op),
        more: (anchor: HTMLElement) => void this.openMore(anchor),
        width: columns[Math.min(caret.column, columns.length - 1)]?.width ?? 0,
        widthOpen: this.widthOpen,
        openWidth: this.handle.openColumnWidth,
        closeWidth: (width: number | null) => this.closeColumnWidth(width),
        heightOpen: this.heightOpen,
        rowHeight: this.heightOpen ? this.caretRowHeight() : { height: null, exact: false },
        closeHeight: (result: { height: number; exact: boolean } | null) => this.closeRowHeight(result),
      }),
    );
  }

  private async openMore(anchor: HTMLElement): Promise<void> {
    const ids = ['table.moveRowUp', 'table.moveRowDown', 'table.select', 'table.deleteTable'];
    const items = menuItemsFor('page.table', commandContext('menu')).filter((item) => ids.includes(item.id));
    const returnFocus = this.editor?.view.dom ?? null;
    await openMenu({ label: t('tables.toolbar.more'), items, anchor, returnFocus });
  }

  private setCurrent(on: boolean): void {
    if (on) currentTable.set(this.handle);
    else if (currentTable.get() === this.handle) currentTable.set(null);
    toggleAttr(this.element, 'data-current', on);
    if (on) this.renderToolbar();
  }

  private mountEditor(): void {
    if (this.editor || this.ctx.page.readOnly) return;
    const block = this.current.id;
    const editor = createBlockEditor(this.editRoot, this.docOf(this.data), {
      kind: 'table',
      block,
      host: this.ctx.host,
    });
    this.editor = editor;
    editor.view.dom.setAttribute('data-app-menu', 'table');
    editor.view.dom.setAttribute('aria-label', t('tables.block'));
    editor.registerPlugin(this.edgeKeys());
    handles.set(editor, this.handle);
    this.pool.adopt?.(block, editor);
    // The sync reads the same document more than once in a row; a long table is read once (DESIGN.md section 18).
    let read: { doc: PMNode; data: TableData } | null = null;
    this.sync = attachTableSync(
      editor,
      block,
      this.ctx.sync,
      (doc) => {
        if (read?.doc === doc && read.data === this.data) return this.data;
        this.data = docToTableData(doc, this.data, this.ctx.cache);
        read = { doc, data: this.data };
        return this.data;
      },
      (data) => {
        const extra = this.withExtras(data);
        return Object.keys(extra).length > 0 ? extra : null;
      },
    );
    this.stopActive = this.ctx.pool.onActiveChange((active) => {
      // Focus visiting the palette or a menu keeps this the current table.
      if (active === null) return;
      this.setCurrent(active === block);
      // Cells selected here do not stay lit once the person works somewhere else (Beta 8 walk B-B03-24).
      if (active !== block) this.collapseCells(editor);
    });
    editor.on('focus', () => this.setCurrent(true));
    editor.on('selectionUpdate', () => this.renderToolbar());
    editor.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) this.afterTyping();
    });
    this.placeHandles();
    this.attachExtras(editor);
  }

  /** Turns a block of selected cells into a caret in the first of them. */
  private collapseCells(editor: Editor): void {
    const { state, view } = editor;
    if (!(state.selection instanceof CellSelection) || view.isDestroyed) return;
    const inside = state.selection.$anchorCell.pos + 2;
    const caret = TextSelection.near(state.doc.resolve(Math.min(inside, state.doc.content.size)));
    view.dispatch(state.tr.setSelection(caret).setMeta('addToHistory', false));
  }

  /**
   * An extra's own write reaches every extra at once: the block's data holds it, and each extra's update runs. So a
   * second extra plans from the data the first one wrote, not from the data before it.
   */
  private echo(patch: Record<string, unknown>): void {
    this.current = { ...this.current, data: applyMergePatch(this.current.data ?? {}, patch) } as BlockJson;
    for (const extra of this.extras) extra.update(this.current);
  }

  /** What features that add to the table may do (see tables/extras.ts). */
  private attachExtras(editor: Editor): void {
    const block = this.current.id;
    const host: TableExtraHost = {
      block,
      page: `${this.ctx.page.id}:${this.ctx.page.client}`,
      element: this.element,
      editor,
      cache: this.ctx.cache,
      data: () => this.current.data,
      table: () => this.latest(),
      apply: async (change, extra) => {
        if (this.sync) await this.sync.flush('command');
        const next = change(this.latest());
        if (!next) return false;
        this.show(next, this.caretCell(), extra);
        if (extra) this.echo(extra);
        await this.send(next, undefined, extra);
        return true;
      },
      patch: async (data) => {
        this.echo(data);
        if (this.sync) await this.sync.flush('command');
        const all = this.withExtras(this.latest(), data);
        return this.ctx.sync.send({ edits: [{ edit: 'patchBlock', block, data: all }] });
      },
      announce: (text) => this.ctx.host.announce(text),
      flag: (id) => this.ctx.host.flag(id),
      insertTable: async (data) => (await import('../tables/insert')).insertTable(data as unknown as TableData),
      insertTables: async (list) =>
        (await import('../tables/insert')).insertTables(list as unknown as readonly TableData[]),
      insertMath: async (source) => (await import('../tables/insert')).insertMathBlock(source),
    };
    for (const def of tableExtras.list()) {
      if (def.flag && !this.ctx.host.flag(def.flag)) continue;
      void startUp(Promise.resolve(def.attach(host))).then(
        (handle) => {
          if (this.gone) handle.destroy();
          else {
            this.extras.push(handle);
            handle.update(this.current);
          }
        },
        (error) => {
          // An extra that loads after its table is gone has no editor to attach to.
          if (!this.gone) console.error('table extra failed', def.id, error);
        },
      );
    }
  }

  /** Keeps the data, the name, and the column edges in step with the editor's document. */
  private afterTyping(): void {
    if (!this.editor) return;
    const before = this.data.columns;
    const data = docToTableData(this.editor.state.doc, this.data, this.ctx.cache);
    this.data = data;
    this.name(this.editor.state.doc);
    const moved =
      before.length !== data.columns.length || before.some((column, i) => column.width !== data.columns[i].width);
    if (moved) this.placeHandles();
  }

  /** Arrow keys at a flowing table's edges move to the flowing block beside it. */
  private edgeKeys(): Plugin {
    return new Plugin({
      key: new PluginKey('opennote.tableEdges'),
      props: {
        handleKeyDown: (view: EditorView, event: KeyboardEvent) => {
          if (isFloating(this.current)) return false;
          const direction = leavingDirection(view, event);
          const neighbor = direction ? flowingNeighbor(this.element, direction) : null;
          const id = neighbor?.dataset.blockId;
          if (!neighbor || !id) return false;
          const target = direction < 0 ? { kind: 'end' as const } : { kind: 'start' as const };
          const next = this.ctx.pool.mount(id, target, 'focus');
          if (next) next.commands.focus(target.kind);
          else neighbor.focus();
          return true;
        },
      },
    });
  }

  private placeHandles(): void {
    this.stopHandles();
    const resize = (column: number, width: number) => this.resize(column, width);
    // The size controls (edges to drag, double click to fit) are part of the structure controls: off with them.
    const structure = this.ctx.host.flag('tables.structureUi');
    const fitColumn = (column: number) =>
      this.fitLine({ op: 'fitColumns' }, { row: 0, column }, 'sheetStructure.announce.fitColumns');
    const stopColumns = attachColumnHandles(
      this.scroller,
      this.data.columns,
      this.ctx.viewport,
      resize,
      structure ? fitColumn : undefined,
    );
    const stopRows = structure
      ? attachRowHandles(
          this.scroller,
          this.ctx.viewport,
          (row, height) =>
            this.fitLine(
              { op: 'rowHeight', height, exact: true },
              { row, column: 0 },
              'sheetStructure.announce.rowHeight',
            ),
          (row) => this.fitLine({ op: 'fitRows' }, { row, column: 0 }, 'sheetStructure.announce.fitRows'),
        )
      : () => {};
    this.stopHandles = () => {
      stopColumns();
      stopRows();
    };
  }

  /** The end of an edge drag or a double click on one: a size change of one line, sent with its sheet settings. */
  private async fitLine(op: TableOp, at: { row: number; column: number }, said: MessageKey): Promise<void> {
    await loadSheetApi();
    if (this.sync) await this.sync.flush('command');
    const applied = applyTableOp(this.latest(), at, await this.measured(op), this.sheetData(), this.book());
    if (!applied) return this.placeHandles();
    this.show(applied.data, applied.caret);
    // The extras draw from the block's data: the new sheet settings reach them now, as an extra's own write does.
    if (applied.extra) this.echo(applied.extra);
    this.ctx.host.announce(t(said));
    await this.send(applied.data, undefined, applied.extra, applied.also);
  }

  /** The end of a column edge drag: one change, coalesced with other resizes of the table. */
  private resize(column: number, width: number): void {
    const caret = this.editor ? this.caretCell() : null;
    const change = applyTableOp(this.latest(), { row: 0, column }, { op: 'columnWidth', width });
    if (!change) return this.placeHandles();
    this.show(change.data, caret);
    this.ctx.host.announce(t('tables.announce.width', { width: change.data.columns[column].width }));
    void this.send(change.data, 'resize');
  }

  liveData(): Record<string, unknown> {
    const { header, columns, rows } = this.latest();
    return { ...this.current.data, header, columns, rows };
  }

  update(next: BlockJson): void {
    // New data draws the table again with the caret where the editor has it, so read a click it has not read yet.
    if (this.editor) readBrowserSelection(this.editor.view);
    const same = next.data === this.given;
    this.given = next.data;
    this.current = same ? { ...next, data: this.current.data } : next;
    placeBlock(this.element, next);
    for (const extra of this.extras) extra.update(this.current);
    if (same) return;
    const incoming = normalizeTableData(next.data);
    if (sameTableData(incoming, this.latest()) && JSON.stringify(this.spansFor(incoming)) === this.spanKey) return;
    const caret = this.editor ? this.caretCell() : null;
    const rows = incoming.rows.length - 1;
    const columns = incoming.columns.length - 1;
    this.show(incoming, caret && { row: Math.min(caret.row, rows), column: Math.min(caret.column, columns) });
    // The core now holds these rows, so typing back to the old ones is still sent.
    if (this.sync) acceptRemoteText(this.sync, JSON.stringify({ rows: this.data.rows }));
  }

  measure() {
    const { element } = this;
    return { x: element.offsetLeft, y: element.offsetTop, w: element.offsetWidth, h: element.offsetHeight };
  }

  destroy(): void {
    this.gone = true;
    this.stopOverflow();
    for (const extra of this.extras) extra.destroy();
    this.extras = [];
    this.stopHandles();
    this.stopActive();
    this.setCurrent(false);
    this.sync?.detach();
    if (this.pool.release) this.pool.release(this.current.id);
    else this.editor?.destroy();
    const root = this.toolbar;
    this.toolbar = null;
    // React warns when a root unmounts during another root's render, so it waits a task.
    if (root) setTimeout(() => root.unmount(), 0);
  }
}

export function createInner(wrapper: HTMLElement, block: BlockJson, ctx: BlockRenderContext): InnerView {
  return new TableView(wrapper, block, ctx);
}
