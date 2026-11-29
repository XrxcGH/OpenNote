// Files deleted outside the app (walk 12 T2-E02-9). The page still lists an image, an attachment, and a recording
// whose files are gone; each block shows the file's name and says the file is missing as soon as it shows.
import { afterEach, describe, expect, it } from 'vitest';
import type { AssetJson, BlockJson } from '../../../services/pages/types';
import { RECORDING_TYPE } from '../audio/state';
import { textPageFixture } from '../test/fixtures';
import { cleanupPages, renderPage } from '../test/harness';
import '../register';

afterEach(() => cleanupPages());

const AT = '2026-10-01T09:00:00.000Z';
const IMAGE = '01k6f0000000000000000i0001';
const FILE = '01k6f0000000000000000f0001';
const RECORDING = '01k6f0000000000000000r0001';

const asset = (name: string, mime: string): AssetJson => ({
  file: `assets/${name}`,
  mime,
  bytes: 1200,
  sha256: '0'.repeat(64),
  name,
  created: AT,
});

const block = (id: string, type: string, order: string, data: Record<string, unknown>): BlockJson => ({
  id,
  type,
  order,
  created: AT,
  modified: AT,
  data,
});

function missingFilesPage() {
  const fixture = textPageFixture('Files that are gone');
  const page = fixture.page;
  page.assets = {
    img1: { ...asset('Cell diagram.png', 'image/png'), width: 32, height: 32 },
    doc1: asset('Lab notes.txt', 'text/plain'),
    ogg1: asset('Lecture.ogg', 'audio/ogg'),
  };
  page.blocks.push(
    block(IMAGE, 'image', 'a1', { asset: 'img1', alt: '' }),
    block(FILE, 'file', 'a2', { asset: 'doc1' }),
    block(RECORDING, RECORDING_TYPE, 'a3', { recording: 'r1' }),
  );
  const timeline = { anchors: [{ frame: 0, timeNs: 0 }], frames: 48_000 * 14 };
  page.view = {
    recordings: {
      r1: {
        id: 'r1',
        state: 'complete',
        started: AT,
        startedNs: 0,
        endedNs: 14e9,
        pauses: [],
        tracks: [{ kind: 'microphone', asset: 'ogg1', timeline, silenceFrames: 0, droppedPackets: 0 }],
      },
    },
  };
  return fixture;
}

const box = (element: Element) => element.getBoundingClientRect();

describe('blocks whose files are gone', () => {
  it('shows each file name with a file missing line, without Play or a hover first', async () => {
    const page = await renderPage({ fixture: missingFilesPage(), flags: { 'page.attachments': true } });

    const image = page.wrapper(IMAGE);
    await expect.poll(() => image.textContent, { timeout: 10_000 }).toContain('File missing');
    expect(image.textContent).toContain('Cell diagram.png');
    expect(image.getAttribute('aria-label')).toMatch(/file missing/);
    // The placeholder holds its text: a 32 px picture's frame no longer clips it.
    const holder = image.querySelector('[class*="placeholder"]')!;
    expect(box(holder).height).toBeGreaterThanOrEqual(72);
    expect(holder.scrollHeight).toBeLessThanOrEqual(holder.clientHeight + 1);
    expect(holder.scrollWidth).toBeLessThanOrEqual(holder.clientWidth + 1);

    const file = page.wrapper(FILE);
    await expect.poll(() => file.textContent, { timeout: 10_000 }).toContain('File missing');
    expect(file.textContent).toContain('Lab notes.txt');
    expect(file.getAttribute('aria-label')).toBe('Attachment: Lab notes.txt, file missing');
    expect(file.querySelector('button')?.disabled).toBe(true);

    const recording = page.wrapper(RECORDING);
    await expect.poll(() => recording.textContent, { timeout: 10_000 }).toContain('File missing: Lecture.ogg');
    expect(recording.getAttribute('aria-label')).toMatch(/file missing/);
  });
});
