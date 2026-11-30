// No kind of insert lands on a block that is already there (walk 13 T2-E02-11). The first fix moved a pasted picture
// below the recording under the caret, but a pasted file card still covered the recording's Skip silence row. Every
// kind goes through one free-spot rule now: pasted and dropped pictures, pasted and dropped files, several files at
// once, and Insert > File. Each test measures the boxes the page shows.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandContext } from '../../../commands/registry';
import type { BlockId, BlockJson } from '../../../services/pages/types';
import { attachFiles } from '../attachments/attach';
import { RECORDING_TYPE } from '../audio/state';
import { whenViewReady } from '../tables/lazyView';
import { textPageFixture } from '../test/fixtures';
import { cleanupPages, renderPage } from '../test/harness';
import type { PageHarness } from '../test/harness';
import '../register';

afterEach(() => cleanupPages());

const AT = '2026-10-01T09:00:00.000Z';
const TEXT = '01k6f0000000000000000t0001';
const RECORDING = '01k6f0000000000000000r0009';

async function png(w: number, h: number): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d')!.fillRect(0, 0, w, h);
  const blob = await new Promise<Blob>((done) => canvas.toBlob((made) => done(made!), 'image/png'));
  return new File([blob], 'pasted.png', { type: 'image/png' });
}

const textFile = (name = 'notes-attach.txt') => new File(['Lab notes for the week'], name, { type: 'text/plain' });

/** A freeform page with a recording right under the caret's text box, where an insert used to land. */
async function pageWithRecording(): Promise<PageHarness> {
  const fixture = textPageFixture('Caret here');
  fixture.page.id = `01k6f0000000000000000p${String(Math.floor(Math.random() * 1e4)).padStart(4, '0')}`;
  const recording: BlockJson = {
    id: RECORDING,
    type: RECORDING_TYPE,
    order: 'a1',
    created: AT,
    modified: AT,
    frame: { x: 0, y: 0 },
    data: { recording: 'r9' },
  };
  fixture.page.blocks.push(recording);
  const timeline = { anchors: [{ frame: 0, timeNs: 0 }], frames: 48_000 * 36 };
  fixture.page.view = {
    recordings: {
      r9: {
        id: 'r9',
        state: 'complete',
        started: AT,
        startedNs: 0,
        endedNs: 36e9,
        pauses: [],
        tracks: [{ kind: 'microphone', asset: 'gone', timeline, silenceFrames: 0, droppedPackets: 0 }],
      },
    },
  };
  const page = await renderPage({
    fixture,
    flags: { 'page.attachments': true, 'page.dropFiles': true, 'page.images': true },
  });
  const caret = page.mounted.layer.view(TEXT)!.measure();
  page.mounted.layer.upsert({ ...recording, frame: { x: caret.x, y: caret.y + caret.h + 40 } });
  await whenViewReady(page.wrapper(RECORDING));
  await expect.poll(() => page.mounted.layer.view(RECORDING)!.measure().h, { timeout: 10_000 }).toBeGreaterThan(60);
  // Attached files go to the memory page service, so the page can show their cards.
  vi.spyOn(commandContext('menu').platform.pageExtras, 'attachBytes').mockImplementation((_page, bytes, name, mime) =>
    page.page.importImage({ kind: 'bytes', bytes, name, mime }),
  );
  // The shell answers a step after a round trip, not in the same tick, so a later paste places before it shows.
  const send = page.mounted.sync.send.bind(page.mounted.sync);
  vi.spyOn(page.mounted.sync, 'send').mockImplementation(async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return send(...args);
  });
  return page;
}

function paste(page: PageHarness, files: readonly File[]): void {
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
  page.editRoot(TEXT).dispatchEvent(event);
}

/** Drops files on the middle of the recording, as a drag from the desktop does. */
function dropOnRecording(page: PageHarness, files: readonly File[]): void {
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  const target = page.wrapper(RECORDING);
  const box = target.getBoundingClientRect();
  const at = { clientX: box.left + 40, clientY: box.top + box.height / 2 };
  target.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true, ...at }));
}

/** Waits for `count` new blocks to show with a size, then expects no two blocks on the page to overlap. */
async function expectNoOverlap(page: PageHarness, before: ReadonlySet<BlockId>, count: number): Promise<void> {
  const fresh = () => page.mounted.layer.blocks().filter((block) => !before.has(block.id));
  await expect.poll(() => fresh().length, { timeout: 15_000 }).toBe(count);
  await expect
    .poll(() => fresh().every((block) => (page.mounted.layer.view(block.id)?.measure().h ?? 0) > 0), {
      timeout: 15_000,
    })
    .toBe(true);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const boxes = page.mounted.layer.blocks().map((block) => ({
    id: block.id,
    type: block.type,
    ...page.mounted.layer.view(block.id)!.measure(),
  }));
  const overlaps: string[] = [];
  for (const a of boxes) {
    if (before.has(a.id)) continue;
    for (const b of boxes) {
      if (a.id === b.id || (!before.has(b.id) && b.id < a.id)) continue;
      const hit = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      if (hit) overlaps.push(`${a.type} ${JSON.stringify(a)} covers ${b.type} ${JSON.stringify(b)}`);
    }
  }
  expect(overlaps).toEqual([]);
}

async function ready(): Promise<{ page: PageHarness; before: Set<BlockId> }> {
  const page = await pageWithRecording();
  await page.type(TEXT, ' ');
  return { page, before: new Set(page.mounted.layer.blocks().map((block) => block.id)) };
}

describe('a new block on a page with a recording', () => {
  it('a pasted picture goes clear of the recording', async () => {
    const { page, before } = await ready();
    paste(page, [await png(400, 300)]);
    await expectNoOverlap(page, before, 1);
  });

  it('a pasted file card goes clear of the recording', async () => {
    const { page, before } = await ready();
    paste(page, [textFile()]);
    await expectNoOverlap(page, before, 1);
  });

  it('several pasted files go clear of the recording and of each other', async () => {
    const { page, before } = await ready();
    paste(page, [textFile('a.txt'), textFile('a much longer name for the second file of the week.txt'), textFile()]);
    await expectNoOverlap(page, before, 3);
  });

  it('a picture dropped on the recording goes below it', async () => {
    const { page, before } = await ready();
    dropOnRecording(page, [await png(400, 300)]);
    await expectNoOverlap(page, before, 1);
  });

  it('a file dropped on the recording goes below it', async () => {
    const { page, before } = await ready();
    dropOnRecording(page, [textFile()]);
    await expectNoOverlap(page, before, 1);
  });

  it('Insert > File goes clear of the recording', async () => {
    const { page, before } = await ready();
    await attachFiles(page.mounted, [textFile(), textFile('second.txt')]);
    await expectNoOverlap(page, before, 2);
  });
  it('three files pasted back to back in the same tick do not land on each other', async () => {
    const { page, before } = await ready();
    paste(page, [textFile('same.txt')]);
    paste(page, [textFile('same.txt')]);
    paste(page, [textFile('same.txt')]);
    await expectNoOverlap(page, before, 3);
  });

  it('files and a picture pasted a few milliseconds apart do not overlap', async () => {
    const { page, before } = await ready();
    const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
    paste(page, [textFile('same.txt')]);
    await wait();
    paste(page, [await png(400, 300)]);
    await wait();
    paste(page, [textFile('same.txt')]);
    await wait();
    paste(page, [textFile('same.txt')]);
    await expectNoOverlap(page, before, 4);
  });

  it('two Insert > File runs started together do not overlap', async () => {
    const { page, before } = await ready();
    await Promise.all([
      attachFiles(page.mounted, [textFile('one.txt')]),
      attachFiles(page.mounted, [textFile('one.txt')]),
    ]);
    await expectNoOverlap(page, before, 2);
  });
});
