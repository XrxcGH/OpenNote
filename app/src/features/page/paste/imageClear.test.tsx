// A pasted image never lands on a block that is already there (walk 12 T2-E02-11). It went below the caret's block
// at once, so it covered the recording under that block, up to the recording's Skip silence switch.
import { afterEach, describe, expect, it } from 'vitest';
import type { BlockJson } from '../../../services/pages/types';
import { textPageFixture } from '../test/fixtures';
import { cleanupPages, renderPage } from '../test/harness';
import '../register';

afterEach(() => cleanupPages());

const AT = '2026-10-01T09:00:00.000Z';
const TEXT = '01k6f0000000000000000t0001';
const BELOW = '01k6f0000000000000000t0009';

async function png(w: number, h: number): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d')!.fillRect(0, 0, w, h);
  const blob = await new Promise<Blob>((done) => canvas.toBlob((made) => done(made!), 'image/png'));
  return new File([blob], 'pasted.png', { type: 'image/png' });
}

describe('a pasted image on a freeform page', () => {
  it('goes below the block under the caret, not over it', async () => {
    const fixture = textPageFixture('Caret here');
    const below: BlockJson = {
      id: BELOW,
      type: 'text',
      order: 'a1',
      created: AT,
      modified: AT,
      frame: { x: 0, y: 0, w: 320 },
      data: { markdown: 'A block under the caret\n\nwith a second line\n\nand a third' },
    };
    fixture.page.blocks.push(below);
    const page = await renderPage({ fixture });
    const caret = page.mounted.layer.view(TEXT)!.measure();
    // The block sits just under the caret's block, where the paste used to put the image.
    page.mounted.layer.upsert({ ...below, frame: { x: caret.x, y: caret.y + caret.h + 40, w: 320 } });
    await page.type(TEXT, ' ');
    const before = new Set(page.mounted.layer.blocks().map((block) => block.id));
    const data = new DataTransfer();
    data.items.add(await png(400, 300));
    page
      .editRoot(TEXT)
      .dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    await expect
      .poll(() => page.mounted.layer.blocks().filter((block) => !before.has(block.id) && block.type === 'image'), {
        timeout: 15_000,
      })
      .toHaveLength(1);
    const image = page.mounted.layer.blocks().find((block) => !before.has(block.id))!;
    const a = page.mounted.layer.view(image.id)!.measure();
    const b = page.mounted.layer.view(BELOW)!.measure();
    const overlaps = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    expect({ image: a, block: b, overlaps }).toMatchObject({ overlaps: false });
  });
});
