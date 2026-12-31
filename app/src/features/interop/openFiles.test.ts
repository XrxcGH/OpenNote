// @vitest-environment node
// Opening a Markdown or text file as a page. The page is made once and linked, typing saves back, and an outside edit
// comes in. An edit on both sides changes neither, and a file the page can't write back exactly is never written.
// checks-disable-file modifiability: one describe block per feature
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InteropClient } from '../../platform/interop';
import type { PagesClient, Platform } from '../../platform/types';
import { beforeExit } from '../../registries';
import { createMemoryNotesService } from '../../services/notes/memory';
import type { NodeId } from '../../services/notes/types';
import type { EditBatch } from '../../services/pages/types';
import type { MountedPage } from '../page';
import { installOpenFiles as startAtLaunch } from './index';
import { OpenFiles, fileTitle, installOpenFiles, openFiles, pageText } from './openFiles';

vi.mock('../../app/flags', () => ({ isEnabled: () => true }));
vi.mock('../page', async () => {
  const { createStore } = await import('../../state/store');
  return { shownMounted: createStore(null, 'shown page of the open files test') };
});

interface Disk {
  text: string;
  modified: number;
}

function world() {
  const disk = new Map<string, Disk>([['C:\\Notes\\Plan.md', { text: '# Plan\n\nBuy pens.', modified: 10 }]]);
  const links: Record<string, string> = {};
  const seen: Record<string, unknown> = {};
  const writes: string[] = [];
  const more = <T>(op: string, args: Record<string, unknown> = {}): Promise<T> => {
    const path = args.path as string;
    const file = disk.get(path);
    const answer = (() => {
      switch (op) {
        case 'open_picked':
          return { path };
        case 'open_read':
          if (!file) throw { code: 'invalid' };
          return { path, text: file.text, modified: file.modified, markdown: !path.endsWith('.txt') };
        case 'open_stat':
          return { exists: Boolean(file), modified: file?.modified ?? null };
        case 'open_write':
          if (!file) throw { code: 'invalid' };
          if (args.expected !== file.modified) throw { code: 'changed', message: '' };
          file.text = args.text as string;
          file.modified += 1;
          writes.push(file.text);
          return { modified: file.modified };
        case 'open_launch':
          return { files: [] };
        case 'open_list':
          return { pages: { ...links }, seen: { ...seen } };
        case 'open_link':
          if (args.path) {
            links[args.page as string] = args.path as string;
            seen[args.page as string] = args.seen;
          } else {
            delete links[args.page as string];
            delete seen[args.page as string];
          }
          return null;
        default:
          throw new Error(op);
      }
    })();
    return Promise.resolve(answer as T);
  };
  const pageTexts = new Map<string, string>();
  const pages = {
    open(id: string) {
      return Promise.resolve({
        initial: { blocks: [{ id: 'b1', type: 'text', order: 'a', data: { markdown: pageTexts.get(id) ?? '' } }] },
        send(batch: EditBatch) {
          for (const edit of batch.edits) {
            if (edit.edit === 'insertBlock') pageTexts.set(id, edit.block.data.markdown as string);
          }
          return Promise.resolve({ seq: 1, orderKeys: {}, canUndo: true, canRedo: false });
        },
        close: () => Promise.resolve(),
      });
    },
  } as unknown as PagesClient;
  const notes = createMemoryNotesService({ seed: 'empty' });
  const opened: string[] = [];
  const start = () =>
    new OpenFiles({
      platform: { pages, interop: { more } as unknown as InteropClient },
      notes,
      openPage: (_notes, page) => {
        opened.push(page);
        return Promise.resolve(true);
      },
      shownText: (page) => Promise.resolve(pageTexts.get(page) ?? null),
    });
  /** OpenNote closed and started again: the pages, the saved links, and the disk stay. */
  const restart = async () => {
    const files = start();
    await files.load();
    return files;
  };
  return { disk, links, seen, writes, pageTexts, notes, opened, files: start(), restart, more, pages };
}

const PLAN = 'C:\\Notes\\Plan.md';

describe('opening a file as a page', () => {
  it('makes a linked page in Opened files once, and shows it again the next time', async () => {
    const { files, notes, links, opened, pageTexts } = world();
    expect(await files.open('C:\\Notes\\Plan.md')).toBe(true);
    const [notebook] = await notes.listNotebooks();
    expect(notebook.title).toBe('Opened files');
    const page = opened[0];
    expect(links[page]).toBe('C:\\Notes\\Plan.md');
    expect(pageTexts.get(page)).toBe('# Plan\n\nBuy pens.');
    expect((await notes.get(page as NodeId))?.title).toBe('Plan');
    await files.open('C:\\Notes\\Plan.md');
    expect(opened).toEqual([page, page]);
    expect((await notes.listNotebooks()).length).toBe(1);
  });

  it('saves typing back, and never rewrites the file just for opening it', async () => {
    const { files, opened, pageTexts, disk, writes } = world();
    await files.open('C:\\Notes\\Plan.md');
    const page = opened[0];
    await files.tick(page);
    expect(writes).toEqual([]);
    pageTexts.set(page, '# Plan\n\nBuy pens and ink.');
    await files.tick(page);
    expect(disk.get('C:\\Notes\\Plan.md')?.text).toBe('# Plan\n\nBuy pens and ink.');
  });

  it('brings in an edit made in another app', async () => {
    const { files, opened, pageTexts, disk } = world();
    await files.open('C:\\Notes\\Plan.md');
    const page = opened[0];
    await files.tick(page);
    disk.set('C:\\Notes\\Plan.md', { text: '# Plan\n\nFrom Notepad.', modified: 99 });
    await files.tick(page);
    expect(pageTexts.get(page)).toBe('# Plan\n\nFrom Notepad.');
  });

  it('keeps typing that arrives while the file is read, and treats it as a change on both sides', async () => {
    const { files, opened, pageTexts, disk, links } = world();
    await files.open(PLAN);
    const page = opened[0];
    const file = { text: 'From Notepad.', modified: 99 };
    let reads = 0;
    disk.set(PLAN, {
      modified: 99,
      get text() {
        // The person types between the look at the page and the file's text coming in.
        if (reads++ === 0) pageTexts.set(page, 'Typed meanwhile');
        return file.text;
      },
    });
    await files.tick(page);
    expect(pageTexts.get(page)).toBe('Typed meanwhile');
    await files.tick(page);
    expect(pageTexts.get(page)).toBe('Typed meanwhile');
    expect(disk.get(PLAN)?.text).toBe('From Notepad.');
    expect(links[page]).toBeUndefined();
  });

  it.each([
    ['front matter and a table', '---\ntitle: A\n---\n\n| a | b |\n| - | - |\n| 1 | 2 |\n'],
    ['mixed line endings', 'one\r\n\r\ntwo\n'],
  ])('opens a file with %s as a copy and never writes it', async (_name, text) => {
    const { files, disk, links, writes, opened, pageTexts } = world();
    disk.set(PLAN, { text, modified: 10 });
    await files.open(PLAN);
    const page = opened[0];
    expect(links[page]).toBeUndefined();
    pageTexts.set(page, 'Typed');
    await files.tick(page);
    await files.leave(page);
    expect(writes).toEqual([]);
    expect(disk.get(PLAN)?.text).toBe(text);
  });

  it('saves Markdown back with its line endings and final newline', async () => {
    const { files, disk, opened, pageTexts } = world();
    disk.set(PLAN, { text: '# Plan\r\n\r\nBuy pens.\r\n', modified: 10 });
    await files.open(PLAN);
    pageTexts.set(opened[0], '# Plan\n\nBuy ink.');
    await files.tick(opened[0]);
    expect(disk.get(PLAN)?.text).toBe('# Plan\r\n\r\nBuy ink.\r\n');
  });

  it('keeps the lines and characters of a text file', async () => {
    const { files, disk, links, writes, opened, pageTexts } = world();
    const path = 'C:\\Notes\\list.txt';
    const text = 'one\n* two\n# three\n\nfour_4 [x]\n  five\n';
    disk.set(path, { text, modified: 10 });
    await files.open(path);
    const page = opened[0];
    expect(links[page]).toBe(path);
    await files.tick(page);
    expect(writes).toEqual([]);
    pageTexts.set(page, `${pageTexts.get(page)}\\\n\\# six\n\nseven`);
    await files.tick(page);
    expect(disk.get(path)?.text).toBe('one\n* two\n# three\n\nfour_4 [x]\n  five\n# six\nseven\n');
  });

  it('brings in an edit made while OpenNote was closed', async () => {
    const { files, restart, disk, writes, opened, pageTexts } = world();
    await files.open(PLAN);
    disk.set(PLAN, { text: 'From Notepad.', modified: 99 });
    await (await restart()).tick(opened[0]);
    expect(pageTexts.get(opened[0])).toBe('From Notepad.');
    expect(writes).toEqual([]);
  });

  it('changes neither side when both changed, also after several ticks', async () => {
    const { files, disk, links, writes, opened, pageTexts } = world();
    await files.open(PLAN);
    const page = opened[0];
    disk.set(PLAN, { text: 'Outside', modified: 50 });
    pageTexts.set(page, 'Inside');
    await files.tick(page);
    await files.tick(page);
    pageTexts.set(page, 'Inside, more');
    await files.tick(page);
    await files.leave(page);
    expect(writes).toEqual([]);
    expect(disk.get(PLAN)?.text).toBe('Outside');
    expect(pageTexts.get(page)).toBe('Inside, more');
    expect(links[page]).toBeUndefined();
    await files.open(PLAN);
    expect(opened[1]).not.toBe(page);
    expect(pageTexts.get(opened[1])).toBe('Outside');
  });

  it.each([
    ['the same text', '# Plan\n\nBuy pens.', true],
    ['different text', 'Outside', false],
  ])('checks an older link without a hash against %s', async (_name, text, linked) => {
    const { files, restart, disk, links, seen, writes, opened } = world();
    await files.open(PLAN);
    delete seen[opened[0]];
    disk.set(PLAN, { text, modified: 99 });
    await (await restart()).tick(opened[0]);
    expect(opened[0] in links).toBe(linked);
    expect(writes).toEqual([]);
  });

  it('saves typing when the page is left, or found changed after a restart', async () => {
    const { files, restart, disk, opened, pageTexts } = world();
    await files.open(PLAN);
    pageTexts.set(opened[0], 'Left at once');
    await files.leave(opened[0]);
    expect(disk.get(PLAN)?.text).toBe('Left at once');
    pageTexts.set(opened[0], 'Not yet saved');
    await (await restart()).tick(opened[0]);
    expect(disk.get(PLAN)?.text).toBe('Not yet saved');
  });

  it('reads the page text in block order and titles pages by file name', () => {
    const blocks = [
      { id: 'b', type: 'text', order: 'b', data: { markdown: 'two' } },
      { id: 'i', type: 'image', order: 'a0', data: {} },
      { id: 'a', type: 'text', order: 'a', data: { markdown: 'one' } },
    ];
    expect(pageText({ blocks } as never)).toBe('one\n\ntwo');
    expect(fileTitle('C:\\Notes\\todo.txt')).toBe('todo');
  });
});

describe('leaving a linked page right after typing', () => {
  let stop: () => void = () => undefined;
  afterEach(() => stop());

  /** The app's own wiring over a linked page that is shown, with typing the page has not been sent yet. */
  async function typedOnShownPage() {
    const { files, opened, pageTexts, disk, notes, more, pages } = world();
    await files.open(PLAN);
    const page = opened[0];
    const { shownMounted } = await import('../page');
    let typed: string | null = '# Plan\n\nBuy ink.';
    const flushAll = () => {
      if (typed !== null) pageTexts.set(page, typed);
      typed = null;
      return Promise.resolve();
    };
    shownMounted.set({ page: { id: page }, sync: { flushAll } } as unknown as MountedPage);
    // The page's own flush, as in page/mount.ts.
    const stopFlush = beforeExit.register({
      id: 'page.flush.test',
      order: 10,
      run: async () => (await flushAll(), { ok: true }),
    });
    const stopFiles = installOpenFiles({ pages, interop: { more } } as unknown as Platform, notes);
    stop = () => (stopFiles(), stopFlush());
    await vi.waitFor(() => {
      expect(openFiles()?.linked(page)).toBe(PLAN);
      expect(beforeExit.list().some((hook) => hook.id === 'interop.openFiles.save')).toBe(true);
    });
    const close = async () => {
      for (const hook of [...beforeExit.list()].sort((a, b) => a.order - b.order)) await hook.run('close');
    };
    return { disk, shownMounted, close };
  }

  it('saves the typing to the file when another page is shown', async () => {
    const { disk, shownMounted } = await typedOnShownPage();
    shownMounted.set({ page: { id: 'another' } } as unknown as MountedPage);
    await vi.waitFor(() => expect(disk.get(PLAN)?.text).toBe('# Plan\n\nBuy ink.'));
  });

  it('saves the typing to the file before OpenNote closes', async () => {
    const { disk, close } = await typedOnShownPage();
    await close();
    expect(disk.get(PLAN)?.text).toBe('# Plan\n\nBuy ink.');
  });
});

describe('at start-up', () => {
  it('opens a file from a second launch that comes before the code for it has loaded', async () => {
    const { links, notes, more, pages } = world();
    let send: (args: string[]) => void = () => undefined;
    const stop = startAtLaunch(
      {
        pages,
        interop: { more },
        window: { onForwardedArgs: (listener: typeof send) => ((send = listener), () => undefined) },
      } as unknown as Platform,
      notes,
    );
    send(['--flag', PLAN]);
    expect(openFiles()).toBeNull();
    await vi.waitFor(() => expect(Object.values(links)).toEqual([PLAN]));
    stop();
    expect(openFiles()).toBeNull();
  });
});
