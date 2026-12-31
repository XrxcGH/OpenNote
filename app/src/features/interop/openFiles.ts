// Opening one Markdown or text file as a page that saves back to the file (A3-18, A4-26, A1-27). The file comes from
// Explorer ("Open with", or OpenNote as the default app), from a second launch, or from Open file. It becomes a page
// in the "Opened files" notebook, linked to the file. While that page is shown, typing is written back to the file
// a moment later, and an edit made to the file in another app comes into the page. A file the page can't write back
// exactly opens as an unlinked copy, and a change on both sides unlinks the page, so neither side is ever lost. The
// host only reads and writes files the person chose (interop/open_files.rs). A shared .opennote file opens through
// Import notes instead.
import { lazy } from 'react';
import { getLocation } from '../../app/location';
import { isEnabled } from '../../app/flags';
import { newId } from '../../editor/ids';
import type { InteropClient } from '../../platform/interop';
import type { Platform } from '../../platform/types';
import { beforeExit } from '../../registries';
import type { NodeId, NodeSummary, NotesService } from '../../services/notes/types';
import type { PageJson } from '../../services/pages/types';
import { showOverlay } from '../../shell/commandbar/overlays';
import { t } from '../../strings/t';
import { showToast } from '../../ui';

const LazyImport = lazy(() => import('./ImportDialog'));

/** How often the shown linked page is saved and its file checked, in milliseconds. */
export const WATCH_MS = 2_000;

const TEXT = /\.(md|markdown|txt)$/i;
const SHARED = /\.opennote$/i;

export interface OpenedFile {
  path: string;
  text: string;
  /** When the file last changed, in milliseconds. */
  modified: number;
  /** False for a .txt file. */
  markdown: boolean;
  /** False when the file is not UTF-8 without a byte order mark. */
  plain?: boolean;
}

/** What the watcher knows of a linked page. */
interface Watched {
  path: string;
  modified: number;
  /** The page's Markdown as last written or read, or null until the first look after a start. */
  text: string | null;
  /** The hash of the file's text as last written or read, without line endings. Null for an older link. */
  hash: string | null;
  markdown: boolean;
  eol: string;
  /** How many line endings the file ends with. */
  trail: number;
}

export interface OpenFilesDeps {
  platform: Pick<Platform, 'pages'> & { interop: InteropClient };
  notes: NotesService;
  /** Opens a page in the workspace. */
  openPage(notes: NotesService, page: NodeId): Promise<boolean>;
  /** The shown page's text blocks, as the window has them now, or null when that page isn't shown. */
  shownText(page: string): Promise<string | null>;
}

const sameFile = (a: string, b: string) =>
  a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();

/** The text of a page's text blocks, in order, as one Markdown text. */
export function pageText(page: Pick<PageJson, 'blocks'>): string {
  return [...page.blocks]
    .filter((block) => block.type === 'text' && typeof block.data.markdown === 'string')
    .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
    .map((block) => block.data.markdown as string)
    .join('\n\n');
}

/** A file's name without its folder and extension: the page's title. */
export const fileTitle = (path: string) =>
  (path.split(/[\\/]/).pop() ?? path).replace(/\.(md|markdown|txt)$/i, '') || path;

export class OpenFiles {
  private readonly watched = new Map<string, Watched>();
  private loaded: Promise<void> | null = null;
  private turn: Promise<void> = Promise.resolve();

  constructor(private readonly deps: OpenFilesDeps) {}

  private more<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const more = this.deps.platform.interop.more;
    if (!more) return Promise.reject(new Error('This copy of OpenNote cannot open files.'));
    return more<T>(op, args);
  }

  /** Reads the saved links once. */
  load(): Promise<void> {
    this.loaded ??= this.more<{ pages: Record<string, string>; seen?: Record<string, { hash: string }> }>('open_list')
      .then(({ pages, seen }) => {
        for (const [page, path] of Object.entries(pages)) {
          if (this.watched.has(page)) continue;
          const hash = seen?.[page]?.hash ?? null;
          this.watched.set(page, { path, modified: 0, text: null, hash, markdown: true, eol: '\n', trail: 0 });
        }
      })
      .catch(() => undefined);
    return this.loaded;
  }

  /** Whether a page is linked to a file. */
  linked(page: string): string | null {
    return this.watched.get(page)?.path ?? null;
  }

  /** The "Opened files" notebook and its section, made when missing. */
  private async place(): Promise<NodeSummary> {
    const { notes } = this.deps;
    const title = t('interop.openFiles.notebook');
    const notebook =
      (await notes.listNotebooks()).find((node) => node.title === title) ??
      (await notes.create({ kind: 'notebook', placement: { parentId: null, beforeId: null }, title }));
    const sectionTitle = t('interop.openFiles.section');
    const children = await notes.listChildren(notebook.id);
    return (
      children.find((node) => node.kind === 'section' && node.title === sectionTitle) ??
      notes.create({ kind: 'section', placement: { parentId: notebook.id, beforeId: null }, title: sectionTitle })
    );
  }

  /** Replaces the page's text with the file's. */
  private async replace(page: string, text: string): Promise<void> {
    const open = await this.deps.platform.pages.open(page as never, { viewport: null });
    try {
      const old = open.initial.blocks.filter((block) => block.type === 'text').map((block) => block.id);
      await open.send({
        edits: [
          ...(old.length > 0 ? [{ edit: 'deleteBlocks' as const, blocks: old }] : []),
          { edit: 'insertBlock', block: { id: newId() as never, type: 'text', data: { markdown: text } } },
        ],
      });
    } finally {
      await open.close().catch(() => undefined);
    }
  }

  /**
   * Opens a file the person chose: a shared .opennote file through Import notes, and a Markdown or text file as its
   * linked page, made the first time, and brought up to date with the file after that.
   */
  async open(path: string): Promise<boolean> {
    if (SHARED.test(path)) {
      await this.more('open_picked', { path }).catch(() => undefined);
      showOverlay('interop-import', LazyImport, {
        interop: this.deps.platform.interop,
        notes: this.deps.notes,
        path,
      });
      return true;
    }
    if (!TEXT.test(path)) return false;
    try {
      const picked = await this.more<{ path: string }>('open_picked', { path });
      const file = await this.more<OpenedFile>('open_read', { path: picked.path });
      await this.load();
      const { notes } = this.deps;
      const { readFileText, hashOf } = await import('./openFilesText');
      const read = readFileText(file);
      const linked = [...this.watched].find(([, w]) => sameFile(w.path, file.path))?.[0];
      if (linked && read.exact && (await notes.get(linked as NodeId).catch(() => null))) {
        await this.inTurn(linked, async (watched) => {
          const text = (await this.deps.shownText(linked)) ?? (await this.stored(linked));
          await this.look(linked, watched, text);
        });
        // Still linked: that page is the file. If not, the file's version opens as a page of its own.
        if (this.watched.has(linked)) {
          await this.deps.openPage(notes, linked as NodeId);
          return true;
        }
      } else if (linked) {
        await this.unlink(linked);
      }
      const section = await this.place();
      const node = await notes.create({
        kind: 'page',
        placement: { parentId: section.id, beforeId: null },
        title: fileTitle(file.path),
      });
      await this.replace(node.id, read.markdown);
      if (read.exact) {
        const { eol, trail, markdown: text } = read;
        const hash = await hashOf(read.body);
        const { modified, markdown } = file;
        const watched: Watched = { path: file.path, modified, text, hash, markdown, eol, trail };
        await this.remember(node.id, watched);
        this.watched.set(node.id, watched);
      } else {
        this.sayCopy(node.id, file.path);
      }
      await this.deps.openPage(notes, node.id);
      return true;
    } catch {
      showToast({ message: t('interop.openFiles.cantOpen', { name: fileTitle(path) }), tone: 'danger' });
      return false;
    }
  }

  /** Saves the shown linked page into its file, or brings in an edit made to the file elsewhere. */
  tick(page: string): Promise<void> {
    return this.inTurn(page, async (watched) => {
      const text = await this.deps.shownText(page);
      if (text !== null) await this.look(page, watched, text);
    });
  }

  /**
   * One last look at a linked page that is no longer shown, or as the app closes: typing since the last tick is saved.
   * While closing, a change on both sides is left for the next start, where the person can see the message.
   */
  leave(page: string, closing = false): Promise<void> {
    return this.inTurn(page, async (watched) => this.look(page, watched, await this.stored(page), closing));
  }

  /** One look at a time. A failed look is tried again: a file that is gone or locked stays as the page has it. */
  private inTurn(page: string, job: (watched: Watched) => Promise<void>): Promise<void> {
    this.turn = this.turn
      .then(async () => {
        const watched = this.watched.get(page);
        if (watched) await job(watched);
      })
      .catch(() => undefined);
    return this.turn;
  }

  /** The page's text blocks as they are stored. */
  private async stored(page: string): Promise<string> {
    const open = await this.deps.platform.pages.open(page as never, { viewport: null });
    try {
      return pageText(open.initial);
    } finally {
      await open.close().catch(() => undefined);
    }
  }

  private async look(page: string, watched: Watched, text: string, closing = false): Promise<void> {
    if (watched.text === null) return this.meet(page, watched, text, closing);
    if (text !== watched.text) return this.save(page, watched, text, closing);
    const stat = await this.more<{ exists: boolean; modified: number | null }>('open_stat', { path: watched.path });
    if (!stat.exists || stat.modified === null || stat.modified === watched.modified) return;
    const file = await this.more<OpenedFile>('open_read', { path: watched.path });
    const { readFileText, hashOf } = await import('./openFilesText');
    const read = readFileText(file);
    if (!read.exact) return this.keepAsCopy(page, watched.path);
    const hash = await hashOf(read.body);
    if (hash !== watched.hash) return this.pull(page, watched, text, file.modified, read, hash);
    Object.assign(watched, { modified: file.modified, eol: read.eol, trail: read.trail });
  }

  /** The first look after a start: the file or the page may have changed since the link last saw them. */
  private async meet(page: string, watched: Watched, text: string, closing: boolean): Promise<void> {
    const file = await this.more<OpenedFile>('open_read', { path: watched.path });
    const { readFileText, bodyOf, hashOf } = await import('./openFilesText');
    const read = readFileText(file);
    // Links made by an older version may hold files that writing would damage.
    if (!read.exact) return this.keepAsCopy(page, watched.path);
    const mine = bodyOf(text, file.markdown);
    const theirs = await hashOf(read.body);
    const { eol, trail } = read;
    Object.assign(watched, { modified: file.modified, markdown: file.markdown, eol, trail });
    if (mine === read.body) {
      Object.assign(watched, { text, hash: theirs });
      return this.remember(page, watched);
    }
    if (theirs === watched.hash) return this.save(page, watched, text, closing);
    if ((await hashOf(mine)) === watched.hash) return this.pull(page, watched, text, file.modified, read, theirs);
    if (!closing) await this.conflict(page, watched.path);
  }

  private async save(page: string, watched: Watched, text: string, closing: boolean): Promise<void> {
    const { readFileText, bodyOf, fileText, hashOf } = await import('./openFilesText');
    const body = bodyOf(text, watched.markdown);
    const hash = await hashOf(body);
    // Nothing the file can hold changed, such as bold in a .txt page.
    if (hash === watched.hash) {
      watched.text = text;
      return;
    }
    try {
      const saved = await this.more<{ modified: number }>('open_write', {
        path: watched.path,
        text: fileText(body, watched.eol, watched.trail),
        expected: watched.modified,
      });
      Object.assign(watched, { modified: saved.modified, text, hash });
      await this.remember(page, watched);
    } catch (error) {
      if ((error as { code?: string }).code !== 'changed') throw error;
      const file = await this.more<OpenedFile>('open_read', { path: watched.path });
      // Only touched, not edited: the next look saves.
      if ((await hashOf(readFileText(file).body)) === watched.hash) watched.modified = file.modified;
      else if (!closing) await this.conflict(page, watched.path);
    }
  }

  /** Brings the file's text into the page, unless the page was typed in since `seen` was read: the next look decides. */
  private async pull(
    page: string,
    watched: Watched,
    seen: string,
    modified: number,
    read: { markdown: string; eol: string; trail: number },
    hash: string,
  ): Promise<void> {
    const { markdown: text, eol, trail } = read;
    if (((await this.deps.shownText(page)) ?? (await this.stored(page))) !== seen) return;
    await this.replace(page, text);
    Object.assign(watched, { modified, text, hash, eol, trail });
    await this.remember(page, watched);
    showToast({ message: t('interop.openFiles.updated', { name: fileTitle(watched.path) }) });
  }

  /** Saves the link with what it last saw, so a change made while OpenNote is closed is noticed. */
  private async remember(page: string, watched: Watched): Promise<void> {
    const { path, modified, hash } = watched;
    await this.more('open_link', { page, path, seen: { modified, hash } });
  }

  private async unlink(page: string): Promise<void> {
    this.watched.delete(page);
    await this.more('open_link', { page, path: null }).catch(() => undefined);
  }

  private sayCopy(page: string, path: string): void {
    showToast({ id: `open-file-${page}`, message: t('interop.openFiles.copy', { name: fileTitle(path) }) });
  }

  private async keepAsCopy(page: string, path: string): Promise<void> {
    await this.unlink(page);
    this.sayCopy(page, path);
  }

  /** Both changed. Unlinking keeps both as they are: no timer or later typing can write over the file. */
  private async conflict(page: string, path: string): Promise<void> {
    await this.unlink(page);
    showToast({
      id: `open-file-${page}`,
      message: t('interop.openFiles.conflict', { name: fileTitle(path) }),
      keepOnPageChange: true,
      action: { label: t('interop.openFiles.loadFile'), run: async () => void (await this.open(path)) },
    });
  }
}

/** Opens the files the app was started with, and the ones a second launch forwards, and keeps linked pages saved. */
export function installOpenFiles(platform: Platform, notes: NotesService): () => void {
  if (!isEnabled('interop.openFiles') || !platform.interop.more) return () => undefined;
  const files = new OpenFiles({
    platform,
    notes,
    openPage: async (n, page) => (await import('../search')).openPage(n, page),
    shownText: async (page) => {
      const { shownMounted } = await import('../page');
      const mounted = shownMounted.get();
      if (mounted?.page.id !== page) return null;
      // The editor sends typing to the page in batches; flushing first means the file gets what the page shows.
      await mounted.sync.flushAll('command').catch(() => undefined);
      const open = await platform.pages.open(page as never, { viewport: null });
      try {
        return pageText(open.initial);
      } finally {
        await open.close().catch(() => undefined);
      }
    },
  });
  current = files;
  void files.load();
  // Typing from the last moment before another page shows, or before the app closes, is saved too.
  let stopLeaving: () => void = () => undefined;
  let stopped = false;
  void import('../page').then(({ shownMounted }) => {
    if (stopped) return;
    let last = shownMounted.get();
    const stopShown = shownMounted.subscribe(() => {
      const before = last;
      last = shownMounted.get();
      if (!before || before.page.id === last?.page.id || !files.linked(before.page.id)) return;
      void before.sync
        .flushAll('pageSwitch')
        .catch(() => undefined)
        .then(() => files.leave(before.page.id));
    });
    const stopExit = beforeExit.register({
      id: 'interop.openFiles.save',
      // After the page's own flush (10).
      order: 11,
      run: async () => {
        const page = shownMounted.get()?.page.id;
        if (page) await files.leave(page, true);
        return { ok: true };
      },
    });
    stopLeaving = () => {
      stopShown();
      stopExit();
    };
  });
  void platform.interop
    .more<{ files: string[] }>('open_launch')
    .then(({ files: paths }) => paths.forEach((path) => void files.open(path)))
    .catch(() => undefined);
  const stop = platform.window.onForwardedArgs((args) => {
    for (const arg of args) if (TEXT.test(arg) || SHARED.test(arg)) void files.open(arg);
  });
  const timer = setInterval(() => {
    const here = getLocation();
    const page = here.view === 'workspace' ? here.pageId : null;
    if (page && files.linked(page)) void files.tick(page);
  }, WATCH_MS);
  return () => {
    stop();
    stopped = true;
    stopLeaving();
    clearInterval(timer);
    if (current === files) current = null;
  };
}

let current: OpenFiles | null = null;

/** The running watcher, for Open file. */
export function openFiles(): OpenFiles | null {
  return current;
}
