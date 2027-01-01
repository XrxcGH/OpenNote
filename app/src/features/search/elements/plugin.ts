// Element tags and links in the text editor (Phase 8). A paragraph, heading, or list item can carry a tag such as
// "To do" and an ID that a link points at. The page editor keeps these as node attributes, but it writes only the
// Markdown. So this plugin loads the attributes from the block data and shows each tag as a badge with an icon and a
// name. After a change it writes the IDs, tags, checked boxes, and paragraph formatting (`paras`) back with
// `patchBlock`. A block that has no IDs, tags, or links stays as it was, because the plugin writes nothing for it.
// A paragraph command's patch goes at once, through the page's sync queue, so it is one undo step in its place
// among the text edits; each undo and redo step puts the block's data back on the editor (T2-C02-4).
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { EditorView } from '@tiptap/pm/view';
import { getLocation } from '../../../app/location';
import type { EditorHost } from '../../../editor/host';
import { LISTS_META } from '../../../editor/extensions/listItem';
import { newId } from '../../../editor/ids';
import { readBrowserSelection } from '../../../editor/keySelection';
import { META_ELEMENT_DATA, META_HIGHLIGHT, META_REMOTE } from '../../../editor/meta';
import { t } from '../../../strings/t';
import { queueInternals, shownMounted } from '../../page';
import { copyLinkText } from '../deeplink/copy';
import { formatLink } from '../deeplink/url';
import { KNOWN_TAGS, TODO, isKnownTag, normalizeTag, tagIcon, tagName } from '../lineTags/defs';
import styles from './elements.module.css';
import { ELEMENT_EVENT } from './events';
import type { ElementAction } from './events';
import {
  applyLineData,
  elementsBetween,
  emptyLineData,
  ensureIds,
  findById,
  hasLineData,
  lineDataOf,
  listElements,
  patchFor,
  readLineData,
  textStart,
} from './model';
import type { LineData } from './model';

export interface ElementOptions {
  tags: boolean;
  links: boolean;
}

const key = new PluginKey<DecorationSet>('opennoteElements');
const REFRESH = 'opennote.elementsRefresh';
const SAVE_DELAY_MS = 600;
const FRAME_DELAY_MS = 40;

/** What this window last knew of each block's line data, so an editor that mounts again shows its tags. */
const known = new Map<string, { base: unknown; data: LineData }>();

const layers = new WeakMap<EditorView, ElementLayer>();

type Mounted = ReturnType<typeof shownMounted.get>;

function pageOf(
  mounted: Mounted,
): { id: string; send: (patch: Record<string, unknown>, block: string) => Promise<unknown> } | null {
  if (!mounted) return null;
  return {
    id: mounted.page.id,
    // Through the sync queue, so the patch reaches the core after the text edits made before it.
    send: (data, block) => mounted.sync.send({ edits: [{ edit: 'patchBlock', block, data }] }),
  };
}

function badges(state: EditorState, view: () => EditorView): DecorationSet {
  const decorations: Decoration[] = [];
  for (const ref of listElements(state.doc)) {
    const tags = (ref.node.attrs.tags as readonly string[] | undefined) ?? [];
    const id = (ref.node.attrs.id as string | null) ?? null;
    if (tags.length === 0 || id === null) continue;
    const checked = Boolean(ref.node.attrs.tagChecked);
    decorations.push(
      Decoration.widget(textStart(ref), () => badge(view, id, tags, checked), {
        side: -1,
        ignoreSelection: true,
        key: `${id}|${tags.join(',')}|${checked}`,
      }),
    );
  }
  return DecorationSet.create(state.doc, decorations);
}

function badge(view: () => EditorView, id: string, tags: readonly string[], checked: boolean): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = styles.badges;
  wrap.contentEditable = 'false';
  for (const tag of tags) {
    if (tag === TODO) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = styles.todo;
      box.checked = checked;
      box.setAttribute('aria-label', t('qolSearch.lineTags.todoBox'));
      box.addEventListener('change', () => toggleChecked(view(), id));
      wrap.append(box);
      continue;
    }
    const chip = document.createElement('span');
    chip.className = styles.chip;
    chip.append(tagIcon(tag), document.createTextNode(tagName(tag)));
    chip.setAttribute('role', 'img');
    chip.setAttribute('aria-label', t('qolSearch.lineTags.chipLabel', { tag: tagName(tag) }));
    wrap.append(chip);
  }
  return wrap;
}

/** Adds the tag to every touched line, or takes it off when they all have it. */
function toggleTag(view: EditorView, tag: string, layer: ElementLayer): void {
  const { from, to } = view.state.selection;
  const refs = elementsBetween(view.state.doc, from, to);
  if (refs.length === 0) return;
  const all = refs.every((ref) => ((ref.node.attrs.tags as string[]) ?? []).includes(tag));
  const tr = view.state.tr;
  ensureIds(tr, newId);
  for (const ref of refs) {
    const node = tr.doc.nodeAt(ref.pos);
    if (!node) continue;
    const held = (node.attrs.tags as string[]) ?? [];
    const next = all ? held.filter((name) => name !== tag) : held.includes(tag) ? held : [...held, tag];
    const attrs = { ...node.attrs, tags: next, tagChecked: tag === TODO && all ? false : node.attrs.tagChecked };
    tr.setNodeMarkup(ref.pos, undefined, attrs);
  }
  view.dispatch(tr.setMeta(META_HIGHLIGHT, true).setMeta('addToHistory', false));
  layer.track();
  layer.saveNow();
}

function toggleChecked(view: EditorView, id: string): void {
  const ref = findById(view.state.doc, id);
  if (!ref) return;
  const attrs = { ...ref.node.attrs, tagChecked: !ref.node.attrs.tagChecked };
  const tr = view.state.tr.setNodeMarkup(ref.pos, undefined, attrs);
  view.dispatch(tr.setMeta(META_HIGHLIGHT, true).setMeta('addToHistory', false));
  layers.get(view)?.saveNow();
}

async function copyLink(view: EditorView, layer: ElementLayer): Promise<void> {
  const here = getLocation();
  const page = here.view === 'workspace' ? here.pageId : null;
  if (!page) return;
  const ref = elementsBetween(view.state.doc, view.state.selection.from, view.state.selection.to)[0];
  if (!ref) return;
  const tr = view.state.tr;
  ensureIds(tr, newId);
  const id = (tr.doc.nodeAt(ref.pos)?.attrs.id as string | null) ?? null;
  if (tr.docChanged) view.dispatch(tr.setMeta(META_HIGHLIGHT, true).setMeta('addToHistory', false));
  if (!id) return;
  layer.track();
  layer.saveNow();
  await copyLinkText(formatLink(page, id));
}

async function chooseTag(view: EditorView, host: EditorHost, layer: ElementLayer): Promise<void> {
  const at = view.coordsAtPos(view.state.selection.head);
  const items = [
    ...KNOWN_TAGS.map((tag, index) => ({ id: tag, label: tagName(tag), shortcut: `Ctrl+${index + 1}` })),
    { id: 'custom', label: t('qolSearch.lineTags.custom'), separatorBefore: true },
  ];
  const label = t('qolSearch.lineTags.menu');
  const chosen = await host.openMenu({ label, items, anchor: { x: at.left, y: at.bottom } });
  if (!chosen) return;
  if (chosen === 'custom') {
    const { askCustomTag } = await import('../lineTags/askCustomTag');
    const name = normalizeTag((await askCustomTag()) ?? '');
    if (name && !view.isDestroyed) toggleTag(view, name, layer);
    return;
  }
  if (isKnownTag(chosen)) toggleTag(view, chosen, layer);
}

/** Loads a block's line data into the editor and writes changes back. One for each text editor. */
class ElementLayer {
  private sent: LineData = emptyLineData();
  /** List definitions a list command added, to save with the next change. */
  private pendingLists: Record<string, unknown> = {};
  private tracked = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private suspended = false;
  private dead = false;
  private stopFrames: () => void = () => undefined;
  /** The page this editor is on. At a page switch, the shown page is no longer it when the last change is written. */
  private mounted: Mounted = null;
  private untrack: () => void = () => undefined;
  /** The write the last flush put in the sync chain. */
  private queued: Promise<void> = Promise.resolve();
  private lastDoc: unknown;
  /** A command changed element data: the next update writes it at once. */
  private urgent = false;
  /** Whether the last change was made here, not a frame's text put in (another window, an undo, or a redo). */
  private local = false;

  constructor(
    private readonly view: EditorView,
    private readonly host: EditorHost,
  ) {
    this.lastDoc = view.state.doc;
    queueMicrotask(() => this.load());
  }

  private get block(): string | null {
    return this.view.dom.closest<HTMLElement>('[data-block-id]')?.dataset.blockId ?? null;
  }

  private get cacheKey(): string | null {
    const page = (this.mounted ?? shownMounted.get())?.page.id;
    return page && this.block ? `${page}/${this.block}` : null;
  }

  private load(): void {
    const block = this.block;
    const mounted = shownMounted.get();
    if (this.dead || !block || !mounted) return;
    this.mounted = mounted;
    // A write still waiting out its delay goes before a page switch, exit, or undo finishes.
    this.untrack = queueInternals(mounted.sync).track({
      block,
      pending: () => this.timer !== null,
      flush: () => {
        if (this.timer === null) return Promise.resolve();
        this.saveNow(true);
        return this.queued;
      },
      composing: () => false,
      compositionDone: () => Promise.resolve(),
    });
    const base = mounted.layer.block(block)?.data;
    const cached = this.cacheKey ? known.get(this.cacheKey) : undefined;
    this.sent = cached && cached.base === base ? cached.data : lineDataOf(base);
    this.tracked = hasLineData(this.sent);
    if (this.tracked) this.apply(this.sent, base?.lists);
    this.stopFrames = mounted.page.onFrame((frame) => {
      const changed = frame.blocks.find((candidate) => candidate.id === block);
      if (changed) setTimeout(() => this.reload(changed.data), FRAME_DELAY_MS);
    });
    // This window's own undo and redo frames do not come through onFrame. The frame is applied by now.
    const stopSteps = mounted.sync.onStep((frame) => {
      const changed = frame.blocks.find((candidate) => candidate.id === block);
      if (changed) this.reload(changed.data);
    });
    const stopFrames = this.stopFrames;
    this.stopFrames = () => {
      stopFrames();
      stopSteps();
    };
  }

  private reload(data: Record<string, unknown>): void {
    if (this.dead) return;
    this.sent = lineDataOf(data);
    this.tracked = this.tracked || hasLineData(this.sent);
    if (this.tracked) this.apply(this.sent, data.lists);
  }

  /** Sets the elements' data, and gives the editor the block's list definitions for its numbering. */
  private apply(data: LineData, lists: unknown): void {
    if (this.view.isDestroyed) return;
    // A redraw puts the editor's selection back, so it reads a click it has not read yet.
    readBrowserSelection(this.view);
    const tr = this.view.state.tr;
    const changed = applyLineData(tr, data);
    if (lists !== undefined) tr.setMeta(LISTS_META, lists);
    if (!changed && lists === undefined) return;
    this.suspended = true;
    try {
      this.view.dispatch(tr.setMeta(META_HIGHLIGHT, true).setMeta('addToHistory', false).setMeta(REFRESH, true));
    } finally {
      this.suspended = false;
    }
  }

  /** From now on this block's IDs, tags, and checked boxes are written with its edits. */
  track(): void {
    this.tracked = true;
  }

  /** A command changed element data (META_ELEMENT_DATA): write it back from now on, with any list definitions. */
  noteElementData(meta: unknown): void {
    this.tracked = true;
    const lists = typeof meta === 'object' && meta !== null ? (meta as { lists?: unknown }).lists : undefined;
    if (typeof lists === 'object' && lists !== null) Object.assign(this.pendingLists, lists);
    this.urgent = true;
  }

  /** Notes whether a change was made here. A frame's text carries no element data to write back. */
  noteChange(local: boolean): void {
    this.local = local;
  }

  update(): void {
    if (this.view.state.doc === this.lastDoc) return;
    this.lastDoc = this.view.state.doc;
    if (!this.tracked || this.suspended) return;
    if (this.urgent) {
      this.urgent = false;
      this.saveNow();
      return;
    }
    if (!this.local) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.saveNow(), SAVE_DELAY_MS);
  }

  /** `flushing`: the sync queue is flushing, so the patch goes straight into its chain instead of flushing again. */
  saveNow(flushing = false): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const block = this.block;
    const mounted = this.mounted ?? shownMounted.get();
    const page = pageOf(mounted);
    if (this.dead || this.view.isDestroyed || !block || !page || !this.tracked) return;
    readBrowserSelection(this.view);
    const tr = this.view.state.tr;
    if (ensureIds(tr, newId)) {
      // The new IDs are part of this write, so they must not start another delay.
      this.suspended = true;
      try {
        this.view.dispatch(tr.setMeta(META_HIGHLIGHT, true).setMeta('addToHistory', false));
      } finally {
        this.suspended = false;
      }
    }
    const next = readLineData(this.view.state.doc);
    const lists = this.pendingLists;
    const hasLists = Object.keys(lists).length > 0;
    const found = patchFor(this.sent, next);
    if (!found && !hasLists) return;
    const patch: Record<string, unknown> = { ...found, ...(hasLists ? { lists } : {}) };
    this.pendingLists = {};
    this.sent = next;
    const base = mounted?.layer.block(block)?.data;
    if (this.cacheKey) known.set(this.cacheKey, { base, data: next });
    const sending: Promise<unknown> =
      flushing && mounted
        ? queueInternals(mounted.sync).enqueue(() => ({ edits: [{ edit: 'patchBlock', block, data: patch }] }), block)
        : page.send(patch, block);
    this.queued = sending.then(
      () => undefined,
      () => {
        // The page keeps the last data it took, so the next change sends the whole difference again.
        this.sent = emptyLineData();
        this.pendingLists = { ...lists, ...this.pendingLists };
      },
    );
  }

  destroy(): void {
    this.saveNow();
    this.untrack();
    this.dead = true;
    this.stopFrames();
  }

  async run(action: ElementAction): Promise<void> {
    if (action.type === 'tag') toggleTag(this.view, action.tag, this);
    else if (action.type === 'copyLink') await copyLink(this.view, this);
    else await chooseTag(this.view, this.host, this);
  }
}

/** Where the last right-click landed inside a selection that spans lines, and the selection it landed in. */
const clicked = new WeakMap<EditorView, { pos: number; from: number; to: number; at: number }>();
const CLICK_MS = 30_000;

/** Narrows a multi-line selection to the clicked line, when the command comes from the menu that click opened. */
export function actOnClickedLine(view: EditorView): void {
  const hit = clicked.get(view);
  clicked.delete(view);
  if (!hit || Date.now() - hit.at > CLICK_MS) return;
  const { from, to } = view.state.selection;
  if (from !== hit.from || to !== hit.to) return;
  view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(hit.pos))));
}

function elementsPlugin(host: EditorHost, options: ElementOptions): Plugin<DecorationSet> {
  let current: EditorView | null = null;
  const view = () => current as EditorView;
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: (_config, state) => (options.tags ? badges(state, view) : DecorationSet.empty),
      apply: (tr, old, _before, state) =>
        options.tags && (tr.docChanged || tr.getMeta(REFRESH)) ? badges(state, view) : old,
    },
    appendTransaction(transactions, _old, state) {
      const layer = current ? layers.get(current) : undefined;
      let command = false;
      for (const tr of transactions) {
        const meta: unknown = tr.getMeta(META_ELEMENT_DATA);
        if (meta !== undefined) layer?.noteElementData(meta);
        command ||= meta !== undefined;
      }
      const changes = transactions.filter((tr) => tr.docChanged);
      if (changes.length > 0) layer?.noteChange(changes.some((tr) => !tr.getMeta(META_REMOTE)));
      // A command's elements get their IDs in the same change, so its patch can go before the view updates end.
      if (!command || !layer) return null;
      const tr = state.tr;
      return ensureIds(tr, newId) ? tr.setMeta(META_HIGHLIGHT, true).setMeta('addToHistory', false) : null;
    },
    props: {
      decorations: (state) => key.getState(state),
      handleDOMEvents: {
        // A right-click acts on the line under the pointer, so the menu's link and tag commands do not use a stale caret.
        contextmenu(editorView: EditorView, event: Event) {
          const mouse = event as MouseEvent;
          const at = editorView.posAtCoords({ left: mouse.clientX, top: mouse.clientY });
          if (!at) return false;
          const { from, to, $from, $to } = editorView.state.selection;
          if (at.pos >= from && at.pos <= to) {
            // A right-click inside a selection that spans lines keeps the selection for copy and cut, but the link and
            // tag commands that follow act on the line that was clicked.
            if ($from.sameParent($to)) clicked.delete(editorView);
            else clicked.set(editorView, { pos: at.pos, from, to, at: Date.now() });
            return false;
          }
          clicked.delete(editorView);
          editorView.focus();
          const selection = TextSelection.near(editorView.state.doc.resolve(at.pos));
          editorView.dispatch(editorView.state.tr.setSelection(selection));
          return false;
        },
        [ELEMENT_EVENT](editorView: EditorView, event: Event) {
          const action = (event as CustomEvent<ElementAction>).detail;
          const allowed = action.type === 'copyLink' ? options.links : options.tags;
          if (allowed) {
            actOnClickedLine(editorView);
            void layers.get(editorView)?.run(action);
          }
          return true;
        },
      },
    },
    view(editorView) {
      current = editorView;
      const layer = new ElementLayer(editorView, host);
      layers.set(editorView, layer);
      return {
        update: () => layer.update(),
        destroy() {
          layer.destroy();
          layers.delete(editorView);
        },
      };
    },
  });
}

/** The editor extension: element tags as badges, element IDs for links, and writing both back. */
export function elementExtensions(host: EditorHost, options: ElementOptions): Extension {
  const wanted = options.tags || options.links;
  return Extension.create({
    name: 'opennoteElements',
    addProseMirrorPlugins: () => (wanted ? [elementsPlugin(host, options)] : []),
  });
}
