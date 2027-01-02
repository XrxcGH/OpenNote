// Turning editor transactions into text edits (ARCHITECTURE.md sections 10.2 to 10.4; owner after WP0: WP2).
//
// Typing waits. It goes 150 ms after its last change, and at least every 300 ms while it continues, in a task of
// its own. Typing is any change without a paste, drop, or cut event, a command, or an automatic change.
//
// Anything else sends the pending typing first, as it was, and then itself, so the core keeps two undo steps. An
// automatic change, such as an input rule, sends the text as typed and then the change. While an input method
// composes, nothing goes; the committed text goes as one batch after compositionend.
//
// Each batch is built when its turn in the queue's chain comes, from the document as it was at the change. So
// batches from every editor and object edit reach the core in the order the person made them.
import type { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import type { Selection, Transaction } from '@tiptap/pm/state';
import { TableMap } from '@tiptap/pm/tables';
import { diffMarkdown, serializeTextBlock, utf8Offset } from '../../../editor/markdown';
import type { MarkdownCache } from '../../../editor/markdown';
import { META_AUTO_CHANGE, META_COMMAND, META_HIGHLIGHT, META_REMOTE } from '../../../editor/meta';
import type { TableData } from '../../../editor/schema/specs';
import { PageServiceError } from '../../../services/pages/types';
import type { BlockId, Edit, EditBatch, NewBlock, UiSelection } from '../../../services/pages/types';
import { isEnabled } from '../../../app/flags';
import { pageExtrasPrefs } from '../qol/prefs';
import { tagEdit } from './inlineTags';
import { reportUnsaved } from './internals';
import { hasResyncListener, queueInternals, reportSendError } from './queue';
import type { FlushReason, QueueInternals, SyncQueue } from './queue';

export interface TextSyncHandle {
  readonly block: BlockId;
  readonly dirty: boolean;
  flush(reason: FlushReason): Promise<void>;
  /** The Markdown the core has. */
  lastSent(): string;
  /** Whether the block is a draft the core does not have yet: its first change inserts it. */
  readonly unsaved: boolean;
  /** Flushes first. */
  detach(): void;
}
export type TableSyncHandle = TextSyncHandle;

/** A block that isn't in page.json yet: its first flush inserts it, after `after` or at the end. */
export interface PendingInsert {
  block: Omit<NewBlock, 'data'>;
  after?: BlockId;
}

/** Typing waits this long after its last change. */
export const TYPING_IDLE = 150;
/** Typing that continues goes at least this often. */
export const TYPING_CEILING = 300;

/** Reasons that send even while an input method composes: the text would otherwise be lost. */
const FINAL: ReadonlySet<FlushReason> = new Set(['unmount', 'pageSwitch', 'hidden', 'exit']);

/** What a sync sends for its block: Markdown, or a table's data. */
type Content = { kind: 'text'; markdown: string } | { kind: 'data'; data: Record<string, unknown> };

interface Source {
  kind: Content['kind'];
  serialize(doc: PMNode): Content;
  /** The coalesce target of typing with this selection. */
  target(doc: PMNode, selection: Selection): string;
  /** Whether a change is more than typing, such as a table's new row. */
  structural(before: PMNode, after: PMNode): boolean;
  /** The block's data in full, also where `serialize` leaves out what the core has. */
  whole(doc: PMNode): Record<string, unknown>;
  /** The core refused what was last serialized, so the next one leaves nothing out. */
  refused?(): void;
}

interface Pending {
  before: UiSelection;
  range: { from: number; to: number };
  target: string;
}

const keyOf = (content: Content) => (content.kind === 'text' ? content.markdown : JSON.stringify(content.data));
const isEmpty = (content: Content) => content.kind === 'text' && content.markdown.trim() === '';

const accepted = new WeakMap<TextSyncHandle, (markdown: string) => void>();

/**
 * Edits that ride in the same batch as a block's new Markdown, so one undo step holds both. For example, a deleted
 * footnote reference takes its note along (R-NOTE-2). `before` is the Markdown the core has, empty for a new block.
 */
export type TextRider = (block: BlockId, before: string, after: string) => readonly Edit[];
const riders = new Set<TextRider>();

/** Adds a rider to every text block's batches. Returns a function that removes it. */
export function addTextRider(rider: TextRider): () => void {
  riders.add(rider);
  return () => void riders.delete(rider);
}

/** Tells a text sync the core now has `markdown` for its block, after a frame replaced the editor's text. */
export function acceptRemoteText(handle: TextSyncHandle, markdown: string): void {
  accepted.get(handle)?.(markdown);
}

type PostTask = (callback: () => void, options: { priority: 'user-visible' }) => Promise<unknown>;

/** Runs `work` in a task of its own at user-visible priority, where the browser has `scheduler.postTask`. */
function inTask(work: () => void): void {
  const scheduler = (globalThis as { scheduler?: { postTask?: PostTask } }).scheduler;
  if (scheduler?.postTask) void scheduler.postTask(work, { priority: 'user-visible' });
  else work();
}

/** The range a transaction changed, in the positions of the document after it. */
function changedRange(tr: Transaction): { from: number; to: number } {
  let from = Infinity;
  let to = -Infinity;
  for (const step of tr.steps) {
    const map = step.getMap();
    if (from <= to) [from, to] = [map.map(from, -1), map.map(to, 1)];
    map.forEach((_oldStart, _oldEnd, start, end) => {
      from = Math.min(from, start);
      to = Math.max(to, end);
    });
  }
  return from <= to ? { from, to } : { from: tr.selection.from, to: tr.selection.from };
}

class Sync implements TextSyncHandle {
  private readonly internals: QueueInternals;
  private sent: string;
  /**
   * How the editor writes the text the core holds, which can differ from `sent` (a trailing space, an empty
   * paragraph): a document that still writes this has nothing to send. Sending it would clear the redo stack.
   */
  private echo: string | null = null;
  private insert: PendingInsert | null;
  /** The tag edit for the batch being built, which goes as a step of its own after the text. */
  private tagNext: Edit | null = null;
  /** Whether batches carry the whole text instead of a splice. */
  private whole: boolean;
  private pending: Pending | null = null;
  private lastSelection: Selection;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private ceiling: ReturnType<typeof setTimeout> | null = null;
  private detached = false;
  /** The document when the editor went away: what a refused batch sends again. */
  private last: PMNode | null = null;
  /** Batches that wait for their turn in the chain. */
  private queued = 0;
  private composeWaiters: (() => void)[] = [];
  private readonly untrack: () => void;

  constructor(
    private readonly editor: Editor,
    readonly block: BlockId,
    private readonly queue: SyncQueue,
    private readonly source: Source,
    initial: { sent: string; insert: PendingInsert | null },
  ) {
    this.internals = queueInternals(queue);
    this.sent = initial.sent;
    this.insert = initial.insert;
    this.whole = !this.internals.host.page.supportsSplice;
    this.lastSelection = editor.state.selection;
    editor.on('transaction', this.onTransaction);
    editor.on('blur', this.onBlur);
    editor.view.dom.addEventListener('compositionend', this.onCompositionEnd);
    this.untrack = this.internals.track({
      block,
      pending: () => this.pending !== null,
      flush: (reason) => this.flush(reason),
      composing: () => this.composing(),
      compositionDone: () => this.compositionDone(),
      typing: () => this.pending !== null || this.queued > 0,
      took: (data) => this.took(data),
      takeOver: (insert) => this.takeOver(insert),
    });
    accepted.set(this, (markdown) => {
      this.sent = markdown;
      this.noteEcho();
    });
    if (!this.insert) this.noteEcho();
  }

  /** Notes how the editor writes the text the core holds now. */
  private noteEcho(): void {
    this.echo = keyOf(this.source.serialize(this.editor.state.doc));
  }

  get dirty(): boolean {
    return this.pending !== null;
  }

  lastSent(): string {
    return this.sent;
  }

  get unsaved(): boolean {
    return this.insert !== null;
  }

  flush(reason: FlushReason): Promise<void> {
    if (!this.pending) return Promise.resolve();
    if (this.editor.view.composing && !FINAL.has(reason)) return Promise.resolve();
    return this.cut(this.editor.state.doc, this.editor.state.selection);
  }

  detach(): void {
    if (this.detached) return;
    void this.flush('unmount');
    this.detached = true;
    this.last = this.editor.state.doc;
    this.clearTimers();
    this.editor.off('transaction', this.onTransaction);
    this.editor.off('blur', this.onBlur);
    this.editor.view.dom.removeEventListener('compositionend', this.onCompositionEnd);
    this.onCompositionEnd();
    // Typing still in the chain must hear what the core takes before it.
    if (this.queued === 0) this.untrack();
  }

  private took(data: Record<string, unknown> | null): void {
    // A table's next patch goes in full, as does a text the core holds another version of.
    this.source.refused?.();
    if (!data) this.whole = true;
    else {
      this.sent = this.source.kind === 'text' ? String(data.markdown) : '';
      this.echo = null;
    }
  }

  private takeOver(insert: PendingInsert): boolean {
    if (this.detached) return false;
    this.insert = insert;
    this.keepUnsent();
    return true;
  }

  private composing(): boolean {
    return !this.detached && this.editor.view.composing;
  }

  private compositionDone(): Promise<void> {
    if (!this.composing()) return Promise.resolve();
    return new Promise((resolve) => this.composeWaiters.push(resolve));
  }

  private ui(selection: Selection): UiSelection {
    return { kind: 'text', block: this.block, anchor: selection.anchor, head: selection.head };
  }

  private clearTimers(): void {
    if (this.idle) clearTimeout(this.idle);
    if (this.ceiling) clearTimeout(this.ceiling);
    this.idle = this.ceiling = null;
  }

  private schedule(): void {
    const fire = () => {
      this.clearTimers();
      inTask(() => void this.flush('timer'));
    };
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(fire, TYPING_IDLE);
    this.ceiling ??= setTimeout(fire, TYPING_CEILING);
  }

  private editsFor(content: Content): Edit[] {
    if (this.insert) {
      const data = content.kind === 'text' ? { markdown: content.markdown } : content.data;
      return [{ edit: 'insertBlock', block: { ...this.insert.block, data }, after: this.insert.after }];
    }
    if (content.kind === 'data') return [{ edit: 'patchBlock', block: this.block, data: content.data }];
    const splice = this.whole ? null : diffMarkdown(this.sent, content.markdown);
    if (!splice) return [{ edit: 'setText', block: this.block, markdown: content.markdown }];
    const at = utf8Offset(this.sent, splice.at);
    return [{ edit: 'spliceText', block: this.block, at, del: splice.del, ins: splice.ins }];
  }

  /** Builds the batch for `doc` when its turn comes; `target` makes it typing. */
  private build(doc: PMNode, selections: EditBatch['ui'], target: string | null): EditBatch | null {
    const content = this.source.serialize(doc);
    const key = keyOf(content);
    if (this.insert ? isEmpty(content) : key === this.sent || key === this.echo) return null;
    const edits = this.editsFor(content);
    if (content.kind === 'text') {
      for (const rider of riders) edits.push(...rider(this.block, this.insert ? '' : this.sent, content.markdown));
    }
    // A typed #word becomes a tag in a step of its own, sent after the text, so Ctrl+Z leaves the plain #word.
    this.tagNext = null;
    if (content.kind === 'text' && isEnabled('page.hashtags') && pageExtrasPrefs.get().hashtags) {
      this.tagNext = tagEdit(this.internals.host.page, this.insert ? '' : this.sent, content.markdown);
    }
    const typing = target !== null && !this.insert;
    this.sent = key;
    this.echo = null;
    this.insert = null;
    const batch: EditBatch = { edits };
    if (typing) batch.coalesce = { kind: 'typing', target };
    if (selections) batch.ui = selections;
    return batch;
  }

  /** Puts the document in the chain as one batch. A refused batch leaves the text to send again. */
  private enqueue(doc: PMNode, selections: EditBatch['ui'], target: string | null): Promise<void> {
    let before = { sent: this.sent, insert: this.insert };
    let tag: Edit | null = null;
    this.queued++;
    const build = () => {
      if (--this.queued === 0 && this.detached) this.untrack();
      before = { sent: this.sent, insert: this.insert };
      const batch = this.build(doc, selections, target);
      tag = batch ? this.tagNext : null;
      this.tagNext = null;
      return batch;
    };
    const failed = (error: unknown) => {
      this.sent = before.sent;
      this.insert = before.insert;
      this.source.refused?.();
      const resync = error instanceof PageServiceError && error.resync;
      // With a listener, the page view reopens the page, and the text waits for that like any other refused text.
      if (resync && !this.whole && !hasResyncListener(this.queue)) {
        // Nobody reopens the page, so the whole text goes instead, and nothing typed is lost.
        this.whole = true;
        void this.enqueue(this.last ?? this.editor.state.doc, undefined, null);
        return;
      }
      this.keepUnsent();
    };
    return this.internals
      .enqueue(build, this.block, failed, () => {
        // An editor opened on this block meanwhile counts from the text before this batch.
        if (this.last) this.internals.took(this.block, this.source.whole(doc));
      })
      .then((ack) => (ack && tag ? this.internals.enqueue(() => ({ edits: [tag!] }), this.block) : null))
      .then(
        () => undefined,
        (error: unknown) => {
          if (error instanceof PageServiceError && error.resync) return reportSendError(this.queue, error);
          if (!this.internals.quiet) {
            reportUnsaved(error, this.source.kind === 'text' ? String(this.source.whole(doc).markdown) : null);
          }
          this.internals.retryLater();
        },
      );
  }

  /**
   * Marks the text as not sent, so the next change, blur, page switch, or exit sends it again. Once the editor is
   * gone, the queue holds its last text instead, also after the page is left.
   */
  private keepUnsent(): void {
    if (this.last) {
      const { kind } = this.source;
      const type = kind === 'text' ? 'text' : 'table';
      this.internals.keep({ block: this.block, type, data: this.source.whole(this.last), insert: this.insert });
      return;
    }
    if (this.pending) return;
    const { doc: now, selection } = this.editor.state;
    const target = this.source.target(now, selection);
    this.pending = { before: this.ui(selection), range: { from: 0, to: now.content.size }, target };
  }

  /** Sends the pending typing, as it was in `doc`, with the selection `after` it. */
  private cut(doc: PMNode, after: Selection): Promise<void> {
    const typed = this.pending;
    this.pending = null;
    this.clearTimers();
    if (!typed) return Promise.resolve();
    return this.enqueue(doc, { before: typed.before, after: this.ui(after) }, typed.target);
  }

  private readonly onTransaction = ({ transaction: tr }: { transaction: Transaction }) => {
    const previous = this.lastSelection;
    this.lastSelection = this.editor.state.selection;
    if (!tr.docChanged || tr.getMeta(META_HIGHLIGHT)) return;
    if (tr.getMeta(META_REMOTE)) {
      const range = this.pending?.range;
      if (range) this.pending!.range = { from: tr.mapping.map(range.from, -1), to: tr.mapping.map(range.to, 1) };
      return;
    }
    if (tr.getMeta(META_AUTO_CHANGE)) this.automatic(tr, previous);
    else if (tr.getMeta('uiEvent') || tr.getMeta(META_COMMAND) || this.source.structural(tr.before, tr.doc)) {
      void this.cut(tr.before, previous);
      // The editor's document, not `tr.doc`: it also has what plugins appended, such as suggestion marks.
      const { doc } = this.editor.state;
      void this.enqueue(doc, { before: this.ui(previous), after: this.ui(this.lastSelection) }, null);
    } else this.typed(tr, previous);
  };

  private typed(tr: Transaction, previous: Selection): void {
    const range = changedRange(tr);
    const target = this.source.target(tr.doc, this.lastSelection);
    const pending = this.pending;
    if (pending) {
      const from = tr.mapping.map(pending.range.from, -1);
      const to = tr.mapping.map(pending.range.to, 1);
      // Typing away from the pending range means the caret jumped: what was typed goes first, as it was.
      if (pending.target !== target || range.from > to || range.to < from) void this.cut(tr.before, previous);
      else pending.range = { from: Math.min(from, range.from), to: Math.max(to, range.to) };
    }
    this.pending ??= { before: this.ui(previous), range, target };
    this.schedule();
  }

  /** The text as typed goes as typing, then the automatic change as a step of its own (section 10.3). */
  private automatic(tr: Transaction, previous: Selection): void {
    // The editor types the character first and changes the text in a transaction of its own (autoChange.ts), so
    // the document before the change is the text as typed.
    const typedDoc = tr.before;
    const typedSelection = this.ui(previous);
    const target = this.source.target(tr.before, previous);
    const before = this.pending?.before ?? this.ui(previous);
    const typingTarget = this.pending?.target ?? target;
    this.pending = null;
    this.clearTimers();
    void this.enqueue(typedDoc, { before, after: typedSelection }, typingTarget);
    void this.enqueue(this.editor.state.doc, { before: typedSelection, after: this.ui(this.lastSelection) }, null);
  }

  private readonly onBlur = () => {
    void this.flush('blur').then(() => this.dropIfEmpty());
  };

  /** An empty floating text box goes away when focus leaves it; one never typed in was never in the page. */
  private dropIfEmpty(): void {
    if (this.detached || this.pending || this.source.kind !== 'text') return;
    const frame = this.insert?.block.frame;
    const floating = this.insert
      ? frame?.x !== undefined && frame.y !== undefined
      : this.internals.mirror.floating(this.block);
    if (!floating || !isEmpty(this.source.serialize(this.editor.state.doc))) return;
    const { frames } = this.internals.host;
    if (this.insert) {
      frames.removeBlock(this.block);
      return;
    }
    const remove = () => ({ edits: [{ edit: 'deleteBlocks' as const, blocks: [this.block] }] });
    this.internals.enqueue(remove, this.block).then(
      () => frames.removeBlock(this.block),
      (error: unknown) => reportSendError(this.queue, error),
    );
  }

  private readonly onCompositionEnd = () => {
    const waiters = this.composeWaiters;
    this.composeWaiters = [];
    waiters.forEach((resolve) => resolve());
    if (this.pending && !this.detached) this.schedule();
  };
}

export function attachTextSync(
  editor: Editor,
  block: BlockId,
  queue: SyncQueue,
  cache: MarkdownCache,
  initialMarkdown: string,
  insert: PendingInsert | null = null,
): TextSyncHandle {
  const source: Source = {
    kind: 'text',
    serialize: (doc) => ({ kind: 'text', markdown: serializeTextBlock(doc, cache) }),
    target: () => block,
    structural: () => false,
    whole: (doc) => ({ markdown: serializeTextBlock(doc, cache) }),
  };
  return new Sync(editor, block, queue, source, { sent: initialMarkdown, insert });
}

/** The row and column of the cell at `pos`, or null outside every cell. */
function cellAt(doc: PMNode, pos: number): { row: number; column: number } | null {
  const $pos = doc.resolve(Math.min(pos, doc.content.size));
  for (let depth = $pos.depth; depth > 1; depth--) {
    const role = $pos.node(depth).type.spec.tableRole as string | undefined;
    if (role === 'cell' || role === 'header_cell') {
      // The table's map gives the slot, so a merged cell earlier in the row does not shift the column (ADR 0064).
      const table = $pos.node(depth - 2);
      const found = TableMap.get(table).findCell($pos.before(depth) - $pos.start(depth - 2));
      return { row: found.top, column: found.left };
    }
  }
  return null;
}

/** Whether two rows have the same ID and the same cells, in the same order. */
function sameRowShape(a: TableData['rows'][number], b: TableData['rows'][number]): boolean {
  if (a === b) return true;
  if (a.id !== b.id) return false;
  const keys = Object.keys(a.cells);
  const others = Object.keys(b.cells);
  return keys.length === others.length && keys.every((key, i) => key === others[i]);
}

/**
 * Whether two reads of a table have the same shape: everything but the cells' text. A read after typing keeps every
 * row the key left alone as the same object, so a long table compares them by reference, not as text.
 */
export function sameShape(a: TableData, b: TableData): boolean {
  if (a === b) return true;
  if (a.header !== b.header || a.rows.length !== b.rows.length) return false;
  if (a.columns !== b.columns && JSON.stringify(a.columns) !== JSON.stringify(b.columns)) return false;
  return a.rows.every((row, i) => sameRowShape(row, b.rows[i]));
}

/**
 * A table block's sync: a patchBlock of `data.rows` for typing, coalesced by cell as `<block>/<row>/<column>`
 * (P3-4). A change to the table's shape sends the whole data. `extra` adds keys to the same patch, such as the
 * formula results a smart table caches (ADR 0061), so one undo step takes back both.
 */
export function attachTableSync(
  editor: Editor,
  block: BlockId,
  queue: SyncQueue,
  toData: (doc: PMNode) => TableData,
  extra: (data: TableData) => Record<string, unknown> | null = () => null,
): TableSyncHandle {
  let shaped: TableData | null = toData(editor.state.doc);
  const source: Source = {
    kind: 'data',
    serialize(doc) {
      const data = toData(doc);
      const same = shaped !== null && sameShape(shaped, data);
      shaped = data;
      return { kind: 'data', data: { ...(same ? { rows: data.rows } : data), ...extra(data) } };
    },
    target(doc, selection) {
      const cell = cellAt(doc, selection.head);
      if (!cell) return block;
      const data = toData(doc);
      return `${block}/${data.rows[cell.row]?.id ?? cell.row}/${data.columns[cell.column]?.id ?? cell.column}`;
    },
    structural: (before, after) => !sameShape(toData(before), toData(after)),
    whole(doc) {
      const data = toData(doc);
      return { ...data, ...extra(data) };
    },
    refused: () => void (shaped = null),
  };
  const initial = JSON.stringify({ rows: toData(editor.state.doc).rows });
  return new Sync(editor, block, queue, source, { sent: initial, insert: null });
}
