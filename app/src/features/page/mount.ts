// Assembles a page view around an open page (owner after WP0: WP3): the viewport, the flow column, the block layer,
// the editor pool, the pointer router, the sync queue, and the frame context that applies undo and other windows'
// changes. PageView.tsx mounts it, and the test harness mounts it without React.
import { newId } from '../../editor/ids';
import type { EditorHost } from '../../editor/host';
import { createMarkdownCache } from '../../editor/markdown';
import type { MarkdownCache } from '../../editor/markdown';
import { commandContext } from '../../commands/registry';
import { beforeExit } from '../../registries';
import type { PageViewMode } from '../../platform/bindings/PageViewMode';
import type { AppliedFrame, BlockId, BlockJson, EditBatch, OpenPage } from '../../services/pages/types';
import type { NodeId } from '../../services/notes/types';
import { osStore } from '../../state/os';
import { createStore } from '../../state/store';
import { announce, openMenu } from '../../ui';
import { menuItemsFor } from '../../commands/menus';
import { t } from '../../strings/t';
import { createBlockLayer } from './blocks/blockLayer';
import type { PageBlockLayer } from './blocks/blockLayer';
import { frameContext } from './blocks/frameContext';
import { markDraft, syncOf } from './blocks/textBlock';
import { createEditorHost, pageSettingsOf } from './editorHost';
import { createFlow } from './layout/flow';
import type { Flow } from './layout/flow';
import { createPageLayout } from './layout/actions';
import { createKeepBelow } from './layout/keepBelow';
import { createChrome } from './chrome/chrome';
import type { Chrome } from './chrome/chrome';
import { openObjectMenu } from './chrome/menu';
import { openSizeAndPosition } from './chrome/sizePosition';
import { registerEscapeToObjects } from './objects/escape';
import { installObjectKeys } from './objects/keys';
import { Objects } from './objects/objects';
import { createObjectsTool } from './objects/objectsTool';
import type { PageLayout } from './layout/actions';
import { attachPageMedia } from './images/attach';
import { shownPage as shownOpenPage } from './history/shown';
import { createEditorPool, shownPool } from './pool/pool';
import type { EditorPool, PagePool } from './pool/pool';
import { createSelectTool } from './pool/selectTool';
import { savePageView } from './runtime';
import { setGeometrySource } from './seams/geometry';
import { pageSelection, selectOnPage } from './seams/selectionStore';
import { createSyncQueue, exitHook, shownQueue } from './sync';
import { keepLinksInPlace } from './linkClicks';
import type { FrameContext, SyncQueue } from './sync';
import { trackPageTyping } from './sync/pageTyping';
import type { Point } from './viewport/camera';
import { readDefaultTab, setDefaultTab, setPageHyphenate } from '../../editor/paragraph/defaultTab';
import { createGestureTool } from './viewport/gestures';
import { rememberView, restoreView } from './viewport/remember';
import { dropDuplicateMenus } from './viewport/menuRequests';
import { createRouter } from './viewport/router';
import type { PointerToolDef } from './viewport/router';
import { shownFitWidth, shownPage } from './viewport/shown';
import { createTitle } from './title/title';
import type { TitleBand } from './title/title';
import { createViewport, shownViewport } from './viewport/viewport';
import { attachMountedPageHooks, shownMounted } from './pagesApi';
import type { PageViewport } from './viewport/viewport';

/** The shown page's block layer, for commands that add or remove whole blocks, such as Insert table. */
export const shownLayer = createStore<PageBlockLayer | null>(null, 'page block layer');

export interface MountedPage {
  readonly page: OpenPage;
  readonly viewport: PageViewport;
  readonly flow: Flow;
  readonly layer: PageBlockLayer;
  readonly pool: PagePool;
  readonly sync: SyncQueue;
  readonly cache: MarkdownCache;
  readonly host: EditorHost;
  readonly title: TitleBand | null;
  readonly layout: PageLayout;
  readonly objects: Objects;
  readonly chrome: Chrome;
  /** Flushes, closes the page, and removes the view. */
  destroy(): Promise<void>;
}

export interface MountOptions {
  classNames: { viewport: string; world: string; underlay: string };
  host?: Partial<EditorHost>;
  /** The compact Reading view; by default it follows the size class, the page, and the saved choice. */
  reading?: boolean;
  /** The compact size class, where pages with floating blocks open in the Reading view. */
  compact?: boolean;
  /** The view this device last chose for the page. */
  savedView?: PageViewMode | null;
  /** The title band, inside the world; `band` is the one the page view showed while the page loaded. */
  title?: {
    text: string;
    changed: string | null;
    band?: HTMLElement | null;
    /** After typing in the title is sent: the page's name in the tree is the same title. */
    onSend?: (title: string) => void;
  };
  /** Called when undo or another window changes the title, tags, or view. */
  onPageFields?(fields: NonNullable<AppliedFrame['page']>): void;
  /** Whether the shown page's stores point at this view; tests that mount several pages turn it off. */
  shown?: boolean;
}

/** Pages with more blocks than this remember their heights. */
const LONG_PAGE_BLOCKS = 20;

/** An empty text box for a page with no text yet. It joins page.json with its first change. */
function draftTextBlock(): BlockJson {
  const now = new Date().toISOString();
  const id = newId();
  const block: BlockJson = { id, type: 'text', order: 'zz', created: now, modified: now, data: { markdown: '' } };
  return markDraft(block, { block: { id, type: 'text' } });
}

/**
 * Gives a page with no text an empty text box. It does so at once, and again when an undo or another window takes
 * the last text block away. Before, an undo of the first insert into a new page left no editor at all. The box
 * goes again, unsaved, when a frame brings a text block back while it is still empty.
 */
function keepTextBox(frames: FrameContext, layer: PageBlockLayer, pool: EditorPool, readOnly: boolean): void {
  if (readOnly) return;
  let draft: BlockId | null = null;
  const hasText = () => layer.blocks().some((block) => block.type === 'text' && block.id !== draft);
  const add = () => {
    if (hasText() || (draft && layer.block(draft))) return;
    const block = draftTextBlock();
    draft = block.id;
    layer.upsert(block);
  };
  const { removeBlock, upsertBlock } = frames;
  frames.removeBlock = (block) => {
    removeBlock(block);
    add();
  };
  frames.upsertBlock = (block) => {
    upsertBlock(block);
    if (!draft || block.type !== 'text' || block.id === draft || !layer.block(draft)) return;
    // Only a box known to be untouched goes: its editor is there, empty, and has sent nothing.
    const editor = pool.editor(draft);
    if (!editor || editor.state.doc.textContent !== '' || syncOf(editor)?.lastSent() !== '') return;
    layer.remove(draft);
    draft = null;
  };
  add();
}

/** The page an OpenNote page link points at (`opennote:page/<id>` or `opennote://page/<id>`), or null. */
export function linkedPage(href: string): string | null {
  const page = /^opennote:(?:\/\/)?page\/([^#?/]+)/i.exec(href)?.[1];
  return page ? decodeURIComponent(page) : null;
}

/**
 * Follows a link to another page (a series' Before and Next, an extracted page): with Ctrl or Command in text being
 * edited, as in other editors, and with a plain click or tap where the text isn't being edited. Web links still open
 * only through the Open link command. Returns a function that stops.
 */
function followPageLinks(container: HTMLElement): () => void {
  const onClick = (event: MouseEvent) => {
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
    const page = link ? linkedPage(link.getAttribute('href') ?? '') : null;
    if (!link || !page) return;
    const editing = link.closest('[contenteditable="true"]') !== null;
    if (editing && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const ctx = commandContext('menu');
    ctx.navigate({ view: 'workspace', notebookId: null, sectionId: null, pageId: page as NodeId });
  };
  container.addEventListener('click', onClick);
  return () => container.removeEventListener('click', onClick);
}

/** The block under a point in page units: a hit test, so only at pointer down. */
function blockAt(viewport: PageViewport, point: Point): BlockId | null {
  const client = viewport.toClient(point.x, point.y);
  const hit = viewport.viewport.ownerDocument.elementFromPoint?.(client.x, client.y) ?? null;
  const wrapper = hit && viewport.world.contains(hit) ? hit.closest<HTMLElement>('[data-block-id]') : null;
  return wrapper?.dataset.blockId ?? null;
}

/** Routes the page's pointers, on the viewport and the chrome: Phase 4's tools for this page, and every registered one. */
function routePointers(container: HTMLElement, viewport: PageViewport, tools: readonly PointerToolDef[]): () => void {
  return createRouter({
    element: container,
    captureElement: viewport.viewport,
    camera: () => viewport.camera(),
    toWorld: (x, y) => viewport.toWorld(x, y),
    blockAt: (point) => blockAt(viewport, point),
    tools,
  });
}

/** Whether a contextmenu target is the page itself: not a block, the title, a control, or text being edited. */
function onEmptyPage(target: Element, container: HTMLElement): boolean {
  return (
    container.contains(target) &&
    !target.closest(
      '[data-block-id], [data-handle], [data-page-title], [data-app-menu], [data-scope~="editor"], button, a, input, textarea',
    )
  );
}

/** The menu of the empty page (what it can add), from right-click, a long press, or a barrel press. */
function openCanvasMenu(event: MouseEvent): void {
  const items = menuItemsFor('page.canvas', commandContext('menu'));
  if (items.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  const keyboard = event.clientX === 0 && event.clientY === 0;
  const anchor = keyboard ? { x: 0, y: 0 } : { x: event.clientX, y: event.clientY };
  void openMenu({ label: t('page.canvas.menuLabel'), items, anchor });
}

/** The object menu from right-click, a long press, Shift+F10, or the Menu key on a block's wrapper or grip. */
function objectMenus(container: HTMLElement, objects: Objects, layer: PageBlockLayer): () => void {
  const onMenu = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const handle = target?.closest<HTMLElement>('[data-handle]');
    const wrapper = target?.closest<HTMLElement>('[data-block-id]');
    const block = handle?.dataset.block ?? wrapper?.dataset.blockId;
    if (!block && target && onEmptyPage(target, container)) return void openCanvasMenu(event);
    if (!block || !layer.block(block) || target?.closest('[data-scope~="editor"]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!objects.selected().includes(block)) objects.select([block], { focus: true });
    const keyboard = event.clientX === 0 && event.clientY === 0;
    const anchor = keyboard ? (layer.view(block)?.element ?? { x: 0, y: 0 }) : { x: event.clientX, y: event.clientY };
    void openObjectMenu(objects, anchor);
  };
  container.addEventListener('contextmenu', onMenu);
  const stopDuplicates = dropDuplicateMenus(container);
  return () => {
    container.removeEventListener('contextmenu', onMenu);
    stopDuplicates();
  };
}

/** Points the shown page's stores at this view. Returns a function that clears them if they still point here. */
function showPage(mounted: Omit<MountedPage, 'destroy'>): () => void {
  shownMounted.set(mounted as MountedPage);
  // A selection belongs to the page it was made on: the page before this one may have left a block selected.
  if (pageSelection.get().blocks.length + pageSelection.get().strokes.length > 0) {
    selectOnPage({ blocks: [], strokes: [] });
  }
  shownViewport.set(mounted.viewport);
  shownPage.set({
    ...mounted.layout,
    objectCommand: (command) => mounted.objects.command(command),
    objectEnabled: (command) => mounted.objects.enabled(command),
  });
  shownFitWidth.set(() => () => mounted.flow.fitWidth());
  shownQueue.set(mounted.sync);
  shownPool.set(mounted.pool);
  shownLayer.set(mounted.layer);
  shownOpenPage.set(mounted.page);
  setGeometrySource((block) => mounted.layer.view(block)?.element ?? null, mounted.viewport);
  return () => {
    if (shownQueue.get() !== mounted.sync) return;
    shownMounted.set(null);
    shownQueue.set(null);
    shownPool.set(null);
    shownLayer.set(null);
    shownOpenPage.set(null);
    shownViewport.set(null);
    shownPage.set(null);
    shownFitWidth.set(null);
    setGeometrySource(null);
  };
}

/** Follows the screen reader: while one runs, the pool neither mounts in idle time nor demotes. */
function followScreenReader(pool: PagePool, host: EditorHost): () => void {
  const sync = () => pool.setScreenReader(host.screenReader());
  sync();
  return osStore.subscribe(sync);
}

/** Pages with floating blocks open in the Reading view in the compact size class, unless Canvas was chosen. */
function opensInReading(page: OpenPage, options: MountOptions): boolean {
  if (options.reading !== undefined) return options.reading;
  const floating = page.initial.blocks.some((block) => block.frame?.x !== undefined && block.frame?.y !== undefined);
  return (options.compact ?? false) && floating && options.savedView !== 'canvas';
}

interface TitleParts {
  readonly page: OpenPage;
  readonly sync: SyncQueue;
  readonly layer: PageBlockLayer;
  readonly pool: PagePool;
}

/** The title band, wired to send typing as setPage and to move into the page on Enter. */
function titleBand(world: HTMLElement, parts: TitleParts, options: MountOptions): TitleBand | null {
  if (!options.title) return null;
  const { page, sync, layer, pool } = parts;
  const batch = (title: string): EditBatch => ({
    edits: [{ edit: 'setPage', title }],
    coalesce: { kind: 'typing', target: 'title' },
  });
  const band = createTitle(world, {
    title: options.title.text,
    changed: options.title.changed,
    band: options.title.band ?? null,
    readOnly: page.readOnly !== null,
    send(title) {
      // The queue holds a refused title and reports it.
      void sync.send(batch(title)).catch(() => undefined);
      options.title?.onSend?.(title);
    },
    enterPage() {
      const first = layer.blocks().find((block) => block.type === 'text');
      if (first) pool.mount(first.id, { kind: 'start' }, 'target');
    },
  });
  const untrack = trackPageTyping(sync, band.waiting, () => {
    const title = band.take();
    if (title === null) return null;
    options.title?.onSend?.(title);
    return batch(title);
  });
  return { ...band, destroy: () => (untrack(), band.destroy()) };
}

/** The title band. A title the core refused on an earlier visit shows again in place of `text`, and is sent again. */
function keptTitleBand(world: HTMLElement, parts: TitleParts, options: MountOptions): TitleBand | null {
  const unsaved = parts.sync.adopt();
  if (parts.sync.hasUnsent()) void parts.sync.flushAll('timer');
  if (unsaved === null || !options.title) return titleBand(world, parts, options);
  const band = titleBand(world, parts, { ...options, title: { ...options.title, text: unsaved } });
  // The page view then passes the tree's name, which may still be the old title: that one doesn't replace this one.
  let old: string | null = options.title.text;
  const setTitle = (title: string) => {
    if (title.trim() !== old) band?.setTitle(title);
    old = null;
  };
  return band && { ...band, setTitle };
}

/** One page is shown at a time: only a shown page sets the tab interval and hyphenation default in force. */
function applyPageDefaults(view: unknown, shown: boolean): void {
  if (!shown) return;
  setDefaultTab(readDefaultTab(view));
  setPageHyphenate(view);
}

export function mountPage(container: HTMLElement, page: OpenPage, options: MountOptions): MountedPage {
  registerEscapeToObjects();
  const cache = createMarkdownCache();
  const viewport = createViewport(container, options.classNames);
  const flow = createFlow(viewport);
  flow.setView(page.initial.view);
  applyPageDefaults(page.initial.view, options.shown !== false);
  const reading = opensInReading(page, options);
  flow.setReading(reading);
  restoreView(page.id, viewport, () => flow.extent());
  const pool = createEditorPool();
  let objects: Objects | null = null;
  let pageSettings = pageSettingsOf(page.initial.view);
  const host = createEditorHost({
    selectBlocks: (blocks, reason) => objects?.selectBlocks(blocks, reason),
    pageSettings: () => pageSettings,
    ...options.host,
  });
  const frames = frameContext(pool, () => layer, {
    setPageFields(fields) {
      if (fields.view) {
        pageSettings = pageSettingsOf(fields.view);
        layout.setView(fields.view);
        applyPageDefaults(fields.view, options.shown !== false);
        layer.setPreferredOrder(fields.view.readingOrder ?? []);
      }
      if (fields.title !== undefined) title?.setTitle(fields.title);
      options.onPageFields?.(fields);
    },
    selectObjects: (blocks) => selectOnPage({ blocks, strokes: [] }),
  });
  const sync = createSyncQueue({ page, cache, frames, announce });
  const layer = createBlockLayer(flow.element, { page, host, viewport, pool, sync, cache, reading });
  layer.apply(page.initial);
  keepTextBox(frames, layer, pool, page.readOnly !== null);
  const title = keptTitleBand(viewport.world, { page, sync, layer, pool }, options);
  const compact = options.compact ?? false;
  const layout = createPageLayout({ page, sync, layer, pool, flow, viewport, title, compact, reading });
  const chrome = createChrome({ container, viewport, layer, pool });
  const keepBelow = createKeepBelow(layer, sync, pool);
  objects = new Objects({
    page,
    sync,
    layer,
    pool,
    viewport,
    openMenu: (anchor) => void openObjectMenu(objects!, anchor),
    openSizeAndPosition: (block) => openSizeAndPosition(container, objects!, layer, block),
    widthChanging: (block) => keepBelow.arm(block),
    rules: () => flow.rules(),
  });
  const gestures = createGestureTool(viewport);
  const select = createSelectTool(pool, { world: viewport.world, pressEmpty: (point) => layout.pressEmpty(point) });
  const objectsTool = createObjectsTool({ objects, layer, viewport, chrome });
  const mounted = { page, viewport, flow, layer, pool, sync, cache, host, title, layout, objects, chrome };
  const stops = [
    rememberView(page.id, viewport),
    routePointers(container, viewport, [gestures, objectsTool, select]),
    keepLinksInPlace(container),
    followPageLinks(container),
    installObjectKeys(viewport.world, objects, layer),
    objectMenus(container, objects, layer),
    () => chrome.destroy(),
    () => keepBelow.stop(),
    () => objects?.destroy(),
    () => layout.stop(),
    () => title?.destroy(),
    () => gestures.destroy(),
    followScreenReader(pool, host),
    options.shown === false ? () => undefined : showPage(mounted),
    beforeExit.register({
      id: `page.flush.${page.client}`,
      order: 10,
      run: exitHook(sync),
    }),
  ];
  pool.watch(viewport.viewport);
  const result: MountedPage = {
    ...mounted,
    async destroy() {
      detachHooks();
      detachMedia();
      await sync.flushAll('pageSwitch').catch(() => undefined);
      // Long pages remember their blocks' heights, so the next open holds their places before they render.
      const heights = layer.heights();
      if (Object.keys(heights).length > LONG_PAGE_BLOCKS) savePageView(page.id, { heights });
      stops.reverse().forEach((stop) => stop());
      // The views go first: each one detaches its sync from its editor before the pool destroys what is left.
      layer.destroy();
      pool.destroy();
      flow.stop();
      viewport.destroy();
      await sync.leave().catch(() => undefined);
    },
  };
  const detachMedia = attachPageMedia(result, container, options.shown !== false);
  // The hooks get the object the shown-page store holds, so a command that reads the store finds what a hook attached.
  const detachHooks = options.shown === false ? () => undefined : attachMountedPageHooks(mounted as MountedPage);
  return result;
}
