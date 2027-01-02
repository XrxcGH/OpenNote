// The send queue (ARCHITECTURE.md sections 10.2 and 10.5; owner after WP0: WP2). Every batch of a page goes
// through one chain, so the core sees edits in the order the person made them. An object edit first flushes every
// dirty editor. Each flush builds its batch only when its turn comes.
//
// Undo and redo flush, wait for the chain to drain, and apply the core's frame. When the step changed something
// outside the focused text box, they say what it was.
import type { MarkdownCache } from '../../../editor/markdown';
import { newId } from '../../../editor/ids';
import { beforeExit } from '../../../registries';
import type { BeforeExitAnswer } from '../../../registries/types';
import { sendingPage } from '../../../services/pages/saveHealth';
import { PageServiceError } from '../../../services/pages/types';
import type {
  AppliedFrame,
  BlockId,
  BlockJson,
  Edit,
  EditBatch,
  JsonPatch,
  NewBlock,
  OpenPage,
  PageId,
  TxnAck,
} from '../../../services/pages/types';
import { t } from '../../../strings/t';
import { showToast } from '../../../ui/toast';
import { describeStep } from './describe';
import { applyFrame } from './frames';
import type { FrameContext } from './frames';
import { internals, notKept, reportSendError, reportUnsaved } from './internals';
import { createMirror } from './mirror';
import type { Mirror } from './mirror';

export type FlushReason =
  'timer' | 'command' | 'caretJump' | 'blur' | 'undo' | 'save' | 'unmount' | 'pageSwitch' | 'hidden' | 'exit';

export interface SyncQueue {
  /** Flushes every dirty editor first, in clientSeq order. */
  send(batch: EditBatch): Promise<TxnAck>;
  flushAll(reason: FlushReason): Promise<void>;
  /** Flush, page_undo, apply the frame, restore the selection, and announce. */
  undo(): Promise<void>;
  redo(): Promise<void>;
  canUndo(): boolean;
  canRedo(): boolean;
  onUndoState(listener: (state: { canUndo: boolean; canRedo: boolean }) => void): () => void;
  /**
   * Hears each undo and redo frame once it is applied. Another window's frames come through the page's own onFrame;
   * together they are every change to the page view this window did not just send, such as an ungroup undone.
   */
  onStep(listener: (frame: AppliedFrame) => void): () => void;
  /** Phase 5: flushes wait while a pen is down. */
  setFlushGate(gate: (() => Promise<void>) | null): void;
  appendToNextBatch(block: BlockId, edits: readonly Edit[]): void;
  /** Keep-below moves, from WP3. */
  addFollowerMoves(block: BlockId, moves: readonly Edit[]): void;
  /** Whether a change hasn't reached the core yet, such as one it refused: the next flush sends it again. */
  hasUnsent(): boolean;
  /**
   * Sends edits made outside the editors, such as text brought in from another app (A2-1), as one request, and
   * shows the result: the core's redo frame of the request is applied, so one undo takes it all back.
   */
  sendAndShow(batch: EditBatch): Promise<TxnAck>;
  /**
   * Closes the page once its view is gone. A page with refused typing, title, or properties stays open instead: they
   * are sent again every half minute and at exit, until the core takes them or, for the title and properties, another
   * change replaces them.
   */
  leave(): Promise<void>;
  /** Takes over what an earlier visit to this page couldn't save. Returns the title among it, or null. */
  adopt(): string | null;
}

export interface SyncHost {
  readonly page: OpenPage;
  readonly cache: MarkdownCache;
  frames: FrameContext;
  announce(text: string, politeness?: 'polite' | 'assertive'): void;
}

/** What the queue flushes before every other edit: a text or table sync. */
export interface Flushable {
  readonly block: BlockId;
  /** Whether it holds typing that hasn't gone yet. */
  pending(): boolean;
  /** Puts the pending change in the chain, unless the reason waits for a composition to end. */
  flush(reason: FlushReason): Promise<void>;
  /** Whether an input method is composing in the block, so frames for it wait. */
  composing(): boolean;
  /** Resolves when no composition is running in the block. */
  compositionDone(): Promise<void>;
  /** Whether the editor holds typing the core does not have yet. */
  typing?(): boolean;
  /**
   * The core now has `data` for the block, or null for not what this editor was told. The editor goes on with the
   * text it holds, and its next batch starts from there.
   */
  took?(data: Record<string, unknown> | null): void;
  /** Takes over a new block the core refused, which the editor shows. False once the editor is gone. */
  takeOver?(insert: NonNullable<KeptTyping['insert']>): boolean;
}

/** What an editor that is gone typed and the core refused. */
export interface KeptTyping {
  readonly block: BlockId;
  readonly type: 'text' | 'table';
  /** The block's data as typed, in full. */
  readonly data: Record<string, unknown>;
  /** Set for a block the core doesn't have yet. */
  readonly insert: { block: Omit<NewBlock, 'data'>; after?: BlockId } | null;
}

interface Kept extends KeptTyping {
  /** From an earlier visit: the editors of this one don't show it. */
  adopted: boolean;
  /** The block changed since, so the typing goes into a block of its own after it, and neither replaces the other. */
  apart: string | null;
  /** The block it belongs to or after is gone. */
  alone: boolean;
}

/** Builds a batch when its turn in the chain comes, or returns null to send nothing. */
export type BatchBuilder = () => EditBatch | null;

export interface QueueInternals {
  readonly host: SyncHost;
  /** The block types and frames the core has, as far as this view knows. */
  readonly mirror: Mirror;
  track(handle: Flushable): () => void;
  /**
   * Puts a batch in the chain. The edits waiting for `block`, such as followers, join it when it's built. `failed`
   * hears a refusal before the promise rejects, so a text sync can take its text back. `after` runs before the next
   * batch is built.
   */
  enqueue(
    build: BatchBuilder,
    block: BlockId | null,
    failed?: (error: unknown) => void,
    after?: (ack: TxnAck) => Promise<void> | void,
  ): Promise<TxnAck | null>;
  /** Holds typing the core refused after its editor went away, until the core takes it. */
  keep(typing: KeptTyping): void;
  /** Tells the block's editors what the core took from an earlier editor of it. */
  took(block: BlockId, data: Record<string, unknown>): void;
  /** Whether unsaved changes are being tried again on the timer, without another message. */
  readonly quiet: boolean;
  /** Sends what is unsaved again in half a minute, without another message. */
  retryLater(): void;
  /** Called after a send fails with `resync`: the page view reopens the page. */
  resync(error: PageServiceError): void;
}

type UndoState = { canUndo: boolean; canRedo: boolean };
type MoveEdit = Extract<Edit, { edit: 'moveBlock' }>;

export { queueInternals, reportSendError } from './internals';

/** How long a follower move waits for its block's text before it goes on its own. */
const FOLLOWER_WAIT = 150;

const resyncListeners = new WeakMap<SyncQueue, Set<(error: PageServiceError) => void>>();

/**
 * Hears a send the core refused because the page is out of date (`resync`), so the page view can reopen the page
 * and remount its editors. Without a listener, a refused text change is sent again as the whole text.
 */
export function onResync(queue: SyncQueue, listener: (error: PageServiceError) => void): () => void {
  let set = resyncListeners.get(queue);
  if (!set) resyncListeners.set(queue, (set = new Set()));
  set.add(listener);
  return () => void set.delete(listener);
}

export function hasResyncListener(queue: SyncQueue): boolean {
  return (resyncListeners.get(queue)?.size ?? 0) > 0;
}

/**
 * Whether the edits riding along with a refused batch wait for the next one. Not after a refusal that names a block
 * the core doesn't have, which they would only meet again, or one that reopens the page.
 */
function keepsRiders(error: unknown): boolean {
  if (!(error instanceof PageServiceError)) return true;
  return !error.resync && error.code !== 'notFound';
}

/** How long "Close anyway" lets a close through after a page's change couldn't be sent. */
const CLOSE_ANYWAY_MS = 10_000;

/**
 * The page's part of the exit handshake: flush, and keep the window open while a change the core refused is still
 * unsent, with "Close anyway" to close within a few seconds without it.
 */
export function exitHook(queue: SyncQueue): () => Promise<BeforeExitAnswer> {
  let closeAnywayUntil = 0;
  return async () => {
    // Not used up by this check: with two pages unsent, the first "Close anyway" must still hold after the second.
    const allowed = Date.now() < closeAnywayUntil;
    await queue.flushAll('exit');
    if (!queue.hasUnsent() || allowed) return { ok: true };
    return {
      ok: false,
      reason: 'pageSync.exitUnsaved',
      closeAnyway: () => void (closeAnywayUntil = Date.now() + CLOSE_ANYWAY_MS),
    };
  };
}

function joinMoves(before: MoveEdit, edit: MoveEdit): MoveEdit {
  const frame = edit.frame === null || before.frame === null ? edit.frame : { ...before.frame, ...edit.frame };
  const place = edit.after !== undefined || edit.before !== undefined ? edit : before;
  const joined: MoveEdit = { edit: 'moveBlock', block: edit.block };
  if (frame !== undefined) joined.frame = frame;
  if (place.after !== undefined) joined.after = place.after;
  if (place.before !== undefined) joined.before = place.before;
  return joined;
}

/** Joins moves of the same block, later fields winning, so a batch moves each block once. */
export function joinEdits(edits: readonly Edit[]): Edit[] {
  const out: Edit[] = [];
  const moves = new Map<BlockId, number>();
  for (const edit of edits) {
    const at = edit.edit === 'moveBlock' ? moves.get(edit.block) : undefined;
    if (edit.edit === 'moveBlock' && at !== undefined) {
      out[at] = joinMoves(out[at] as MoveEdit, edit);
      continue;
    }
    if (edit.edit === 'moveBlock') moves.set(edit.block, out.length);
    out.push(edit);
  }
  return out;
}

type PageField = 'title' | 'properties';

/** Pages left with typing, a title, or properties the core refused, kept open until it takes them. */
const leftPages = new Map<PageId, Queue>();
const RETRY_MS = 30_000;

/** The parts of an edit that set the page's title or properties, each as an edit of its own. */
function pageFields(edit: Edit): [PageField, Edit][] {
  if (edit.edit !== 'setPage') return [];
  const out: [PageField, Edit][] = [];
  if (edit.title !== undefined) out.push(['title', { edit: 'setPage', title: edit.title }]);
  const properties = (edit.view as { properties?: unknown } | undefined)?.properties;
  if (properties !== undefined) out.push(['properties', { edit: 'setPage', view: { properties } as JsonPatch }]);
  return out;
}

class Queue implements SyncQueue, QueueInternals {
  readonly mirror: Mirror;
  private readonly handles = new Set<Flushable>();
  private readonly listeners = new Set<(state: UndoState) => void>();
  private readonly stepListeners = new Set<(frame: AppliedFrame) => void>();
  private readonly waiting = new Map<BlockId, Edit[]>();
  /** A title or properties the core refused, sent again by the next flush unless a newer one replaces it. */
  private readonly refused = new Map<PageField, Edit>();
  private kept: Kept[] = [];
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private gate: (() => Promise<void>) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private steps: Promise<void> = Promise.resolve();
  private followerTimer: ReturnType<typeof setTimeout> | null = null;
  private state: UndoState = { canUndo: false, canRedo: false };
  /** Set once the page's view is gone and the queue only holds what is unsaved. Lets go of the page. */
  private forget: (() => void) | null = null;
  /** While unsaved changes are tried again on the timer: the person was told once, and is asked again at exit. */
  quiet = false;

  constructor(readonly host: SyncHost) {
    this.mirror = createMirror(host.page.initial);
    host.page.onFrame((frame) => this.remote(frame));
    host.page.onExternal((change) => {
      if (change.action === 'reloaded') this.kept.forEach((kept) => this.setApart(kept));
    });
  }

  async send(batch: EditBatch): Promise<TxnAck> {
    // The title bar says "Saving" from now, while the flushes before it run, until the core has the batch.
    const sent = sendingPage();
    try {
      // Not flushAll: the batch keeps its place in the chain, without waiting for what is already in it.
      await this.flushDirty('command');
      const ack = await this.enqueue(() => batch, null);
      if (!ack) throw new PageServiceError('invalid', 'The batch was empty.', false);
      return ack;
    } finally {
      sent();
    }
  }

  async sendAndShow(batch: EditBatch): Promise<TxnAck> {
    const ack = await this.send(batch);
    await this.drain();
    // Undo and redo again in the core: the redo frame holds every changed block in full, which the editors apply.
    // The editors still show the page from before, so the undo frame needs no applying.
    const undone = await this.host.page.undo();
    const redone = undone ? await this.host.page.redo() : null;
    if (redone) {
      await applyFrame(redone, this.host.frames, this.host.cache, 'remote');
      this.mirror.applied(redone);
      this.setState(redone);
    }
    return ack;
  }

  async flushAll(reason: FlushReason): Promise<void> {
    await this.flushDirty(reason);
    // A batch queued earlier has nothing pending, but has not reached the core yet.
    await this.drain();
  }

  private async flushDirty(reason: FlushReason): Promise<void> {
    if (this.gate) await this.gate();
    if (this.followerTimer) clearTimeout(this.followerTimer);
    this.followerTimer = null;
    const flushes = [...this.handles].map((handle) => handle.flush(reason));
    if (this.waiting.size > 0) flushes.push(this.enqueue(() => null, null).then(() => undefined));
    await Promise.all(flushes);
    for (const kept of [...this.kept]) await this.sendKept(kept);
    // After the flushes: one that carries a newer title or properties replaces the refused one.
    if (this.refused.size === 0) return;
    const again = () => (this.refused.size > 0 ? { edits: [...this.refused.values()] } : null);
    await this.enqueue(again, null).catch((error: unknown) => {
      // The page is gone, so no later try can save them.
      if ((error as Partial<PageServiceError>).code === 'notFound') this.refused.clear();
      this.report(error);
    });
  }

  undo(): Promise<void> {
    return this.queueStep('undo');
  }

  redo(): Promise<void> {
    return this.queueStep('redo');
  }

  /**
   * Runs undos and redos one at a time. Ctrl+Z pressed quickly starts the next step before the last frame is
   * applied, and a frame worked out against the older text lands at the wrong positions, which can throw.
   */
  private queueStep(direction: 'undo' | 'redo'): Promise<void> {
    const run = this.steps.then(() => this.step(direction));
    this.steps = run.catch(() => undefined);
    return run;
  }

  canUndo(): boolean {
    return this.state.canUndo;
  }

  canRedo(): boolean {
    return this.state.canRedo;
  }

  onUndoState(listener: (state: UndoState) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  onStep(listener: (frame: AppliedFrame) => void): () => void {
    this.stepListeners.add(listener);
    return () => void this.stepListeners.delete(listener);
  }

  setFlushGate(gate: (() => Promise<void>) | null): void {
    this.gate = gate;
  }

  appendToNextBatch(block: BlockId, edits: readonly Edit[]): void {
    this.wait(block, edits);
  }

  addFollowerMoves(block: BlockId, moves: readonly Edit[]): void {
    this.wait(block, moves);
  }

  hasUnsent(): boolean {
    return this.waiting.size > 0 || this.held() || [...this.handles].some((handle) => handle.pending());
  }

  async leave(): Promise<void> {
    await this.drain();
    const { page } = this.host;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (!this.held()) return page.close();
    this.adopt();
    this.gate = null;
    const retry = async () => {
      await this.retry();
      if (!this.held()) this.forget?.();
    };
    const timer = setInterval(() => void retry(), RETRY_MS);
    const stopExit = beforeExit.register({ id: `page.left.${page.client}`, order: 10, run: exitHook(this) });
    this.forget = () => {
      clearInterval(timer);
      stopExit();
      leftPages.delete(page.id);
      void page.close().catch(() => undefined);
    };
    leftPages.set(page.id, this);
  }

  adopt(): string | null {
    const earlier = leftPages.get(this.host.page.id);
    if (earlier) {
      for (const [field, edit] of earlier.refused) if (!this.refused.has(field)) this.refused.set(field, edit);
      this.kept.push(...earlier.kept.map((kept) => ({ ...kept, adopted: true })));
      earlier.forget?.();
    }
    const title = this.refused.get('title');
    return title?.edit === 'setPage' ? (title.title ?? null) : null;
  }

  keep(typing: KeptTyping): void {
    this.kept = this.kept.filter((kept) => kept.adopted || kept.block !== typing.block);
    this.hold({ ...typing, adopted: false, apart: null, alone: false });
  }

  /** Holds refused typing, unless an editor shows the new block it is for: that one sends it with what it has. */
  private hold(kept: Kept): void {
    const { insert, block } = kept;
    const shown = kept.adopted ? [] : this.editorsOf(block);
    if (insert && shown.some((handle) => handle.takeOver?.(insert))) return;
    this.kept.push(kept);
    // Opened while the core still had the batch, the editor counts from a text the core refused.
    shown.forEach((handle) => handle.took?.(null));
  }

  took(block: BlockId, data: Record<string, unknown>): void {
    this.editorsOf(block).forEach((handle) => handle.took?.(data));
  }

  private editorsOf(block: BlockId): Flushable[] {
    return [...this.handles].filter((handle) => handle.block === block);
  }

  retryLater(): void {
    if (this.forget) return;
    this.retryTimer ??= setTimeout(() => {
      this.retryTimer = null;
      void this.retry().then(() => {
        if (this.hasUnsent()) this.retryLater();
      });
    }, RETRY_MS);
  }

  /** Whether something the core refused is held here, outside every editor. */
  private held(): boolean {
    return this.refused.size > 0 || this.kept.length > 0;
  }

  private async retry(): Promise<void> {
    this.quiet = true;
    await this.flushAll('timer')
      .catch(() => undefined)
      .finally(() => (this.quiet = false));
  }

  private setApart(kept: Kept): void {
    // A block that was never in the page can't have changed there.
    if (!kept.insert) kept.apart ??= newId();
  }

  private editFor(kept: Kept): Edit {
    const { block, type, data, insert, apart, alone } = kept;
    const after = alone ? {} : { after: insert ? insert.after : block };
    if (insert) return { edit: 'insertBlock', block: { ...insert.block, data }, ...after };
    if (apart) return { edit: 'insertBlock', block: { id: apart, type, data }, ...after };
    if (type === 'text') return { edit: 'setText', block, markdown: String(data.markdown) };
    return { edit: 'patchBlock', block, data };
  }

  private async sendKept(kept: Kept): Promise<void> {
    const build = () => {
      if (!this.kept.includes(kept)) return null;
      if (this.typingIn(kept.block)) {
        // The editor on the same visit still has this typing in its text. On a later visit it holds other typing.
        if (!kept.adopted) return null;
        this.setApart(kept);
      }
      this.kept = this.kept.filter((other) => other !== kept);
      return { edits: [this.editFor(kept)] };
    };
    const gone = (error: unknown) => (error as Partial<PageServiceError>).code === 'notFound';
    const failed = (error: unknown) => {
      if (!gone(error)) this.hold(kept);
    };
    try {
      await this.enqueue(build, kept.block, failed, (ack) => this.tookKept(kept, ack));
    } catch (error) {
      if (gone(error)) {
        // Without the block and the one before it: after that, the page itself is gone, and no later try can save it.
        if (!kept.alone) {
          this.setApart(kept);
          kept.alone = true;
          this.kept.push(kept);
          return this.sendKept(kept);
        }
      } else this.retryLater();
      if (!this.quiet) reportUnsaved(error, kept.type === 'text' ? String(kept.data.markdown) : null);
    }
  }

  /** Whether an editor of the block holds typing the core doesn't have. */
  private typingIn(block: BlockId): boolean {
    return this.editorsOf(block).some((handle) => handle.typing?.() ?? handle.pending());
  }

  /** Shows typing the core just took, or leaves the editor alone when the person typed in it meanwhile. */
  private async tookKept(kept: Kept, ack: TxnAck): Promise<void> {
    if (this.forget) return;
    if (kept.apart || !this.typingIn(kept.block)) return this.showKept(kept, ack);
    this.took(kept.block, kept.data);
    if (!kept.adopted) return;
    // The editor doesn't show this typing, and its next text replaces it: it stays in a block of its own.
    this.setApart(kept);
    try {
      const copied = await this.run(() => ({ edits: [this.editFor(kept)] }), null);
      if (copied) await this.showKept(kept, copied);
    } catch (error) {
      this.kept.push(kept);
      this.retryLater();
      if (!this.quiet) reportUnsaved(error, kept.type === 'text' ? String(kept.data.markdown) : null);
    }
  }

  /** Shows typing the core took on a later visit: the editors opened with the page as it was without it. */
  private async showKept(kept: Kept, ack: TxnAck): Promise<void> {
    const id = kept.insert?.block.id ?? kept.apart ?? kept.block;
    const known = this.mirror.get(id);
    const at = new Date().toISOString();
    const first = this.host.page.initial.blocks.find((block) => block.id === id) ?? { created: at, modified: at };
    const order = ack.orderKeys[id] ?? known?.order ?? '';
    const shape = { type: kept.type, frame: known?.frame, order, data: { ...known?.data, ...kept.data } };
    const frame: AppliedFrame = {
      blocks: [{ ...first, id, ...shape } as BlockJson],
      removed: [],
      page: null,
      assets: {},
      ui: null,
      canUndo: ack.canUndo,
      canRedo: ack.canRedo,
    };
    await applyFrame(frame, this.host.frames, this.host.cache, 'remote', true);
    this.mirror.applied(frame);
  }

  track(handle: Flushable): () => void {
    this.handles.add(handle);
    // What was refused before the editor opened again: the editor shows it.
    const waiting = this.kept.filter((kept) => kept.block === handle.block && !kept.adopted);
    this.kept = this.kept.filter((kept) => !waiting.includes(kept));
    waiting.forEach((kept) => this.hold(kept));
    return () => void this.handles.delete(handle);
  }

  enqueue(
    build: BatchBuilder,
    block: BlockId | null,
    failed?: (error: unknown) => void,
    after?: (ack: TxnAck) => Promise<void> | void,
  ): Promise<TxnAck | null> {
    const sent = sendingPage();
    const run = async () => {
      const ack = await this.run(build, block, failed);
      if (ack) await after?.(ack);
      return ack;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    next.then(sent, sent);
    return next;
  }

  resync(error: PageServiceError): void {
    resyncListeners.get(this)?.forEach((listener) => listener(error));
  }

  private async run(build: BatchBuilder, block: BlockId | null, failed?: (error: unknown) => void) {
    const built = build();
    const taken = this.takeWaiting(block);
    const extra = taken.flatMap(([, edits]) => edits);
    if (!built && extra.length === 0) return null;
    const batch: EditBatch = built
      ? { ...built, edits: joinEdits([...built.edits, ...extra]) }
      : { edits: joinEdits(extra) };
    const fields = batch.edits.flatMap(pageFields);
    try {
      const ack = await this.host.page.send(batch);
      this.mirror.sent(batch, ack);
      // A new text box shows with a stand-in key until its first change reaches the core, and blocks inserted
      // after it must sort below it.
      for (const [id, order] of Object.entries(ack.orderKeys)) this.host.frames.reorder(id, order);
      for (const [field] of fields) this.refused.delete(field);
      // An editor's later text holds what it typed before. Typing from an earlier visit isn't in it.
      this.kept = this.kept.filter((kept) => kept.block !== block || kept.adopted);
      this.kept.filter((kept) => kept.block === block).forEach((kept) => this.setApart(kept));
      this.setState(ack);
      return ack;
    } catch (error) {
      if (keepsRiders(error)) {
        this.putBack(taken);
        for (const [field, edit] of fields) this.refused.set(field, edit);
        // Reported here, since the title and the properties don't all report their own.
        if (fields.length > 0) this.report(error);
      }
      failed?.(error);
      throw error;
    }
  }

  private report(error: unknown): void {
    if (!this.quiet) reportSendError(this, error);
  }

  private takeWaiting(block: BlockId | null): [BlockId, Edit[]][] {
    const found = block === null ? undefined : this.waiting.get(block);
    const taken: [BlockId, Edit[]][] = block === null ? [...this.waiting] : found ? [[block, found]] : [];
    taken.forEach(([id]) => this.waiting.delete(id));
    return taken;
  }

  /** Edits that rode along with a refused batch wait for the next one, ahead of any that came since. */
  private putBack(taken: readonly [BlockId, Edit[]][]): void {
    for (const [id, edits] of taken) this.waiting.set(id, [...edits, ...(this.waiting.get(id) ?? [])]);
  }

  private wait(block: BlockId, edits: readonly Edit[]): void {
    if (edits.length === 0) return;
    this.waiting.set(block, [...(this.waiting.get(block) ?? []), ...edits]);
    if (this.followerTimer) clearTimeout(this.followerTimer);
    this.followerTimer = setTimeout(() => this.sendLoneFollowers(), FOLLOWER_WAIT);
  }

  /** A block with no pending text sends its followers on their own; one with pending text takes them along. */
  private sendLoneFollowers(): void {
    this.followerTimer = null;
    const busy = new Set([...this.handles].filter((handle) => handle.pending()).map((handle) => handle.block));
    for (const id of [...this.waiting.keys()].filter((block) => !busy.has(block))) {
      this.enqueue(() => null, id).catch((error: unknown) => reportSendError(this, error));
    }
  }

  private setState(next: UndoState): void {
    if (next.canUndo === this.state.canUndo && next.canRedo === this.state.canRedo) return;
    this.state = { canUndo: next.canUndo, canRedo: next.canRedo };
    this.listeners.forEach((listener) => listener(this.state));
  }

  private async drain(): Promise<void> {
    for (let last: unknown = null; last !== this.chain;) {
      last = this.chain;
      await this.chain;
    }
  }

  private async step(direction: 'undo' | 'redo'): Promise<void> {
    await this.flushAll('undo');
    // The step itself runs in the chain, so another window's frame or an edit typed meanwhile waits for it.
    const apply = () => this.applyStep(direction);
    const next = this.chain.then(apply, apply);
    this.chain = next.catch(() => undefined);
    await next;
  }

  private async applyStep(direction: 'undo' | 'redo'): Promise<void> {
    let frame: AppliedFrame | null;
    try {
      frame = await (direction === 'undo' ? this.host.page.undo() : this.host.page.redo());
    } catch (error) {
      this.stepFailed(direction, error);
      return;
    }
    if (!frame) {
      this.host.announce(t(direction === 'undo' ? 'pageSync.nothingToUndo' : 'pageSync.nothingToRedo'));
      this.setState(direction === 'undo' ? { ...this.state, canUndo: false } : { ...this.state, canRedo: false });
      return;
    }
    const said = describeStep(frame, this.mirror, direction);
    const { outsideFocus } = await applyFrame(frame, this.host.frames, this.host.cache, direction);
    this.mirror.applied(frame);
    this.overtaken(frame);
    this.setState(frame);
    this.stepListeners.forEach((listener) => listener(frame));
    if (outsideFocus && said) this.host.announce(said);
  }

  private stepFailed(direction: 'undo' | 'redo', error: unknown): void {
    const code = (error as Partial<PageServiceError>).code;
    const changed = t(direction === 'undo' ? 'pageSync.undoFailed' : 'pageSync.redoFailed');
    showToast({ id: 'page-undo-failed', message: code === 'precondition' ? changed : notKept(error), tone: 'danger' });
  }

  /** Another window's change applies like an undo frame, without moving the selection (section 10.7). */
  private remote(frame: AppliedFrame): void {
    const apply = async () => {
      // With the view gone, a frame only says whether it replaces what is still unsaved.
      if (this.forget) return this.overtaken(frame);
      await this.compositions(frame);
      await applyFrame(frame, this.host.frames, this.host.cache, 'remote');
      this.mirror.applied(frame);
      this.overtaken(frame);
      this.setState(frame);
    };
    this.chain = this.chain.then(apply, apply).catch(() => undefined);
  }

  /**
   * An undo or another window that changes the title or properties since wins over a refused one. Typing in a block
   * they changed is kept beside it.
   */
  private overtaken(frame: AppliedFrame): void {
    const changed = new Set([...frame.blocks.map((block) => block.id), ...frame.removed]);
    for (const kept of this.kept) {
      if (changed.has(kept.block)) this.setApart(kept);
      if (frame.removed.includes(kept.insert?.after ?? kept.block)) kept.alone = true;
    }
    if (frame.page?.title !== undefined) this.refused.delete('title');
    if (frame.page?.view && 'properties' in frame.page.view) this.refused.delete('properties');
  }

  /** Frames for a block wait while an input method composes in it (section 10.4). */
  private async compositions(frame: AppliedFrame): Promise<void> {
    const ids = new Set([...frame.blocks.map((block) => block.id), ...frame.removed]);
    const busy = [...this.handles].filter((handle) => ids.has(handle.block) && handle.composing());
    await Promise.all(busy.map((handle) => handle.compositionDone()));
  }
}

export function createSyncQueue(host: SyncHost): SyncQueue {
  const queue = new Queue(host);
  internals.set(queue, queue);
  return queue;
}
