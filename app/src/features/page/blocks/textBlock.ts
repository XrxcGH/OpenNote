// The text block renderer (ARCHITECTURE.md section 7; owner after WP0: WP3). A text block opens as static DOM from
// its parsed Markdown, inside the element its editor will edit. The pool mounts the editor in place on pointer
// down, focus, a target, or in idle time, and demotes it back to static DOM when it is far away and idle. The
// editing root keeps its role, name, and focus through both, so assistive technology sees one node throughout.
import { applyTextLayout } from '../textLayout/apply';
import type { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { createBlockEditor } from '../../../editor/extensions/kit';
import { highlightStatic } from '../../../editor/highlight';
import { parseTextBlock, serializeTextBlock } from '../../../editor/markdown';
import { applyElementData } from '../../../editor/markdown/elements';
import { readLists } from '../../../editor/paragraph/numbering';
import { renderStatic, staticOptions } from '../../../editor/schema/dom';
// eslint-disable-next-line opennote/feature-boundaries -- The search index pulls the whole feature into start-up; this model file is small.
import { hasLineData, lineDataOf } from '../../search/elements/model';
import type { BlockId, BlockJson } from '../../../services/pages/types';
import { t } from '../../../strings/t';
import type { PagePool } from '../pool/pool';
import { countTasks, finishedModeOf } from '../qol/checklist';
import { pageExtrasPrefs } from '../qol/prefs';
import qolStyles from '../qol/qol.module.css';
import { pageView } from '../runtime';
import { blockLaidOut } from '../seams/geometry';
import { attachTextSync } from '../sync';
import type { PendingInsert, TextSyncHandle } from '../sync';
import layoutStyles from '../layout/layout.module.css';
import styles from './blocks.module.css';
import type { BlockRenderContext, BlockRendererDef, BlockView } from './types';

const drafts = new WeakMap<BlockJson, PendingInsert>();
const syncs = new WeakMap<Editor, TextSyncHandle>();
const ephemeral = new WeakSet<BlockJson>();

/** Fired on a draft's wrapper when it loses focus empty and untouched; the page removes it unsaved. */
export const DISCARD_DRAFT = 'opennote-discard-draft';

/** A text box that isn't in page.json yet. Its first change inserts it. */
export function markDraft(block: BlockJson, insert: PendingInsert): BlockJson {
  drafts.set(block, insert);
  return block;
}

/** A draft that disappears if it loses focus while still empty: a caret for a new text box. */
export function markEphemeral(block: BlockJson): BlockJson {
  ephemeral.add(block);
  return block;
}

/** The sync of a mounted text block's editor. */
export function syncOf(editor: Editor): TextSyncHandle | null {
  return syncs.get(editor) ?? null;
}

/** The text of a text block as it is now, which the layer's copy of the block is not while it is being typed in. */
export interface LiveText {
  liveDoc(): PMNode;
  liveMarkdown(): string;
}

/** The live text of a text block's view, or null for any other kind of block. */
export function liveText(view: BlockView | null): LiveText | null {
  return view instanceof TextBlockView ? view : null;
}

/**
 * A block as it is now. The block layer's copy of a text block keeps the Markdown it was opened or last replaced with,
 * not what was typed since, so anything that reads a shown text block's Markdown takes its editor's live Markdown.
 * A table's cells and a panel's data are the same: their views give the data the layer's copy lacks.
 */
export function liveBlock(layer: { view(id: BlockId): BlockView | null }, block: BlockJson): BlockJson {
  if (block.type !== 'text') {
    const data = layer.view(block.id)?.liveData?.();
    return data && data !== block.data ? { ...block, data } : block;
  }
  const live = liveText(layer.view(block.id));
  if (!live) return block;
  const markdown = live.liveMarkdown();
  return markdown === block.data.markdown ? block : { ...block, data: { ...block.data, markdown } };
}

/** A view the block layer renders in two steps: a sized wrapper first, its content when it is near the viewport. */
export interface LazyBlockView extends BlockView {
  readonly rendered: boolean;
  render(): void;
}

export function isLazy(view: BlockView): view is LazyBlockView {
  return typeof (view as Partial<LazyBlockView>).render === 'function';
}

const markdownOf = (block: BlockJson) => (typeof block.data.markdown === 'string' ? block.data.markdown : '');

/** Whether a block sits at its own frame rather than in the flow. */
export function isFloating(block: BlockJson): boolean {
  // A break has no frame (R-BRK-1): a reader ignores one.
  return block.type !== 'break' && block.frame?.x !== undefined && block.frame?.y !== undefined;
}

/** Whether a block is a text box or a panel (study tape, flashcards, a mind map...): the kinds that have a grip. */
export function hasGrip(block: BlockJson): boolean {
  return block.type === 'text' || block.type.startsWith('ext:');
}

/** Floating blocks sit at their frame; flowing ones stack in the column. */
export function placeBlock(element: HTMLElement, block: BlockJson): void {
  const frame = block.frame;
  const floating = isFloating(block);
  element.classList.toggle(styles.floating, floating);
  const text = floating && block.type === 'text';
  element.style.left = floating ? `${frame!.x}px` : '';
  // A floating text box's top is a rule of the stylesheet: on ruled paper it snaps to the rules (see layout/rules.ts).
  element.style.top = floating && !text ? `${frame!.y}px` : '';
  if (text) element.style.setProperty('--frame-y', `${frame!.y}px`);
  else element.style.removeProperty('--frame-y');
  element.classList.toggle(styles.textBox, text);
  element.style.inlineSize = frame?.w !== undefined ? `${frame.w}px` : '';
  // A floating text box without a width is as wide as its content (ARCHITECTURE.md section 6.3).
  element.classList.toggle(layoutStyles.autoWidth, text && frame?.w === undefined);
  element.classList.toggle(layoutStyles.setWidth, text && frame?.w !== undefined);
  applyTextLayout(element, block);
}

/** The height an unrendered block holds: the one remembered on this device, or a guess from its Markdown. */
function heldHeight(page: BlockRenderContext['page'], block: BlockId, markdown: string): number {
  const remembered = pageView(page.id)?.heights?.[block];
  if (remembered) return remembered;
  const lines = markdown.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 72)), 0);
  return lines * 24;
}

function attributesOf(element: HTMLElement): [string, string][] {
  return [...element.attributes].map((attribute) => [attribute.name, attribute.value]);
}

function restoreAttributes(element: HTMLElement, saved: readonly [string, string][]): void {
  for (const name of element.getAttributeNames()) element.removeAttribute(name);
  for (const [name, value] of saved) element.setAttribute(name, value);
}

function editingRoot(block: BlockJson): HTMLElement {
  const root = document.createElement('div');
  root.className = 'ProseMirror';
  root.setAttribute('role', 'textbox');
  root.setAttribute('aria-multiline', 'true');
  root.setAttribute('aria-label', t('page.block.textEditor'));
  root.setAttribute('spellcheck', 'false');
  root.setAttribute('autocapitalize', 'sentences');
  root.tabIndex = 0;
  root.dataset.scope = 'editor';
  root.dataset.block = block.id;
  return root;
}

class TextBlockView implements LazyBlockView, LiveText {
  readonly element: HTMLElement;
  readonly editRoot: HTMLElement;
  rendered = false;
  private markdown: string;
  private doc: PMNode | null = null;
  /**
   * The Markdown of the text an editor held when it closed. Its save can still be queued then, so the editor's last
   * accepted save (this.markdown, which the next editor diffs against) can lack the last typing.
   */
  private typed: string | null = null;
  private editor: Editor | null = null;
  private sync: TextSyncHandle | null = null;
  private draft: PendingInsert | null;
  private readonly ephemeral: boolean;
  private touched = false;
  private readonly saved: [string, string][];
  private readonly unregister: () => void;
  private doneLine: HTMLElement | null = null;
  private reveal = false;
  private readonly stopPrefs: () => void;

  constructor(
    private block: BlockJson,
    private readonly ctx: BlockRenderContext,
  ) {
    this.markdown = markdownOf(block);
    this.draft = drafts.get(block) ?? null;
    this.ephemeral = ephemeral.has(block);
    this.element = document.createElement('div');
    this.element.className = styles.block;
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-label', t('page.block.text'));
    this.element.tabIndex = -1;
    this.element.dataset.blockId = block.id;
    const box = document.createElement('div');
    box.className = styles.text;
    box.style.setProperty('--placeholder', JSON.stringify(t('page.block.placeholder')));
    this.editRoot = editingRoot(block);
    this.editRoot.style.minBlockSize = `${heldHeight(ctx.page, block.id, this.markdown)}px`;
    this.saved = attributesOf(this.editRoot);
    box.append(this.editRoot);
    this.element.append(box);
    placeBlock(this.element, block);
    this.editRoot.addEventListener('focus', this.onFocus);
    this.stopPrefs = pageExtrasPrefs.subscribe(() => this.refreshChecklist());
    this.unregister = (ctx.pool as PagePool).register(block.id, {
      root: this.editRoot,
      mount: () => this.mount(),
      unmount: () => this.unmount(),
      dirty: () => (this.sync?.dirty ?? false) || this.draft !== null,
    });
    // A new text box is ready for typing at once, with its placeholder showing.
    if (this.draft) ctx.pool.mount(block.id, null, 'target');
  }

  render(): void {
    if (this.rendered || this.editor) return;
    this.rendered = true;
    this.doc ??= parseTextBlock(this.markdown);
    this.drawStatic(this.doc);
    this.editRoot.style.minBlockSize = '';
    this.refreshChecklist();
    blockLaidOut(this.block.id);
  }

  liveDoc(): PMNode {
    return this.editor ? this.editor.state.doc : (this.doc ??= parseTextBlock(this.markdown));
  }

  liveMarkdown(): string {
    return this.editor ? serializeTextBlock(this.editor.state.doc, this.ctx.cache) : (this.typed ?? this.markdown);
  }

  /** Draws the static text. Its code is colored in idle time, so it looks the same before an editor mounts. */
  private drawStatic(doc: PMNode): void {
    // The same line data and list definitions the mounted editor is given, so mounting changes nothing on the page.
    const lines = lineDataOf(this.block.data);
    renderStatic(
      hasLineData(lines) ? applyElementData(doc, lines) : doc,
      this.editRoot,
      readLists(this.block.data.lists),
      staticOptions(this.ctx.host),
    );
    if (this.ctx.host.flag('page.codeHighlight')) void highlightStatic(this.editRoot, doc).catch(() => undefined);
  }

  update(next: BlockJson): void {
    const markdown = markdownOf(next);
    // A move or a lock hands back the data this view already had, which is older than what was typed since.
    const same = next.data === this.block.data;
    this.block = next;
    placeBlock(this.element, next);
    this.refreshChecklist();
    if (this.editor || same || markdown === this.markdown) return;
    this.markdown = markdown;
    this.typed = null;
    this.doc = null;
    if (!this.rendered) return;
    this.rendered = false;
    this.render();
  }

  measure() {
    const { element } = this;
    return { x: element.offsetLeft, y: element.offsetTop, w: element.offsetWidth, h: element.offsetHeight };
  }

  destroy(): void {
    this.stopPrefs();
    this.editRoot.removeEventListener('focus', this.onFocus);
    this.unregister();
    this.element.remove();
  }

  private mount(): Editor {
    this.render();
    const doc = this.doc ?? parseTextBlock(this.markdown);
    const editor = createBlockEditor(this.editRoot, doc, { kind: 'text', block: this.block.id, host: this.ctx.host });
    const sync = attachTextSync(editor, this.block.id, this.ctx.sync, this.ctx.cache, this.markdown, this.draft);
    this.typed = null;
    syncs.set(editor, sync);
    editor.on('update', this.onUpdate);
    editor.on('blur', this.onBlur);
    this.editor = editor;
    this.sync = sync;
    this.refreshChecklist();
    return editor;
  }

  private unmount(): void {
    const { editor, sync } = this;
    if (!editor || !sync) return;
    this.doc = editor.state.doc;
    this.markdown = sync.lastSent();
    this.typed = serializeTextBlock(editor.state.doc, this.ctx.cache);
    this.draft = null;
    sync.detach();
    editor.off('update', this.onUpdate);
    editor.off('blur', this.onBlur);
    editor.destroy();
    this.editor = null;
    this.sync = null;
    const name = this.editRoot.getAttribute('aria-label');
    restoreAttributes(this.editRoot, this.saved);
    if (name) this.editRoot.setAttribute('aria-label', name);
    this.editRoot.style.minBlockSize = '';
    this.drawStatic(this.doc);
    this.refreshChecklist();
  }

  /** The finished-items choice of this box and its done count: hidden items, and "2 of 5 done". */
  private refreshChecklist(): void {
    const on = this.ctx.host.flag('page.checklistExtras');
    const mode = on ? finishedModeOf(this.block.data) : 'keep';
    if (mode === 'hide') this.element.dataset.finished = this.reveal ? 'shown' : 'hide';
    else delete this.element.dataset.finished;
    const counting = on && pageExtrasPrefs.get().doneCount;
    if (!on || !(counting || mode === 'hide') || !(this.editor || this.rendered)) return this.setDoneLine(null);
    const { done, total } = countTasks(this.liveDoc());
    if (total === 0) return this.setDoneLine(null);
    const parts: string[] = [];
    if (counting) parts.push(t('pageExtras.checklist.count', { done, total }));
    if (mode === 'hide' && done > 0) parts.push(t('pageExtras.checklist.hidden', { count: done }));
    this.setDoneLine(parts.length > 0 ? parts.join(' · ') : null, mode === 'hide' && done > 0);
  }

  private setDoneLine(text: string | null, toggle = false): void {
    if (text === null) {
      this.doneLine?.remove();
      this.doneLine = null;
      return;
    }
    if (!this.doneLine) {
      this.doneLine = this.element.appendChild(document.createElement('div'));
      this.doneLine.className = qolStyles.doneLine;
    }
    this.doneLine.replaceChildren(text);
    if (!toggle) return;
    const button = this.doneLine.appendChild(document.createElement('button'));
    button.type = 'button';
    button.className = qolStyles.doneToggle;
    button.textContent = t(this.reveal ? 'pageExtras.checklist.hide' : 'pageExtras.checklist.show');
    button.addEventListener('click', () => {
      this.reveal = !this.reveal;
      this.refreshChecklist();
    });
  }

  private readonly onUpdate = () => {
    this.touched = true;
    if (this.doneLine || pageExtrasPrefs.get().doneCount) this.refreshChecklist();
    blockLaidOut(this.block.id);
  };

  private readonly onBlur = () => {
    if (!this.ephemeral || this.touched || (this.editor?.state.doc.textContent ?? '') !== '') return;
    const discard = new CustomEvent(DISCARD_DRAFT, { bubbles: true, detail: this.block.id });
    queueMicrotask(() => this.element.dispatchEvent(discard));
  };

  /** Tab, a screen reader, or a script focused the static root: mount with the caret where it last was. */
  private readonly onFocus = () => {
    if (!this.editor) this.ctx.pool.mount(this.block.id, { kind: 'remembered' }, 'focus');
  };
}

export const textBlockRenderer: BlockRendererDef = {
  id: 'text',
  types: ['text'],
  priority: 0,
  create: (block, ctx) => new TextBlockView(block, ctx),
};
