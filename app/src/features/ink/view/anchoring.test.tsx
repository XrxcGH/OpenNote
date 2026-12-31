// T2-10: ink anchored to a word moves by the full distance its word moves when lines are added above it.
import { afterEach, describe, expect, it } from 'vitest';
import { followDelta, offsetFrom, quoteAt } from '../anchor';
import type { InkStroke } from '../model/types';
import { anchorStrokes, placeNow } from './anchoring';
import type { InkHost } from './host';
import type { InkSurface } from './surface';

const holders: HTMLElement[] = [];
afterEach(() => holders.splice(0).forEach((h) => h.remove()));

function page(lines: string[]): HTMLElement {
  const root = document.body.appendChild(document.createElement('div'));
  root.style.cssText = 'position:absolute;left:0;top:0;font:16px/28px sans-serif';
  holders.push(root);
  for (const text of lines) root.appendChild(document.createElement('p')).textContent = text;
  root.querySelectorAll('p').forEach((p) => (p.style.margin = '0'));
  return root;
}

describe('anchored ink follows its word', () => {
  it('moves by the full distance when two lines are inserted above', () => {
    const root = page(['Alpha line one', 'Bravo line two', 'Charlie line three']);
    const bravo = root.children[1] as HTMLElement;
    const text = bravo.textContent!;
    const at = 6;
    const anchor = { at, quote: quoteAt(text, at) };
    const before = placeNow(bravo, anchor)!;
    // The ink sits 20 px above and 12 px left of the anchored word when it is drawn.
    const ink = { x: before.x - 12, y: before.y - 20 };
    const offset = offsetFrom(before, ink);

    root.insertBefore(document.createElement('p'), root.firstChild).textContent = 'new one';
    root.insertBefore(document.createElement('p'), root.firstChild).textContent = 'new two';
    root.querySelectorAll('p').forEach((p) => (p.style.margin = '0'));
    const after = placeNow(bravo, anchor)!;

    expect(after.y - before.y).toBe(56);
    const delta = followDelta(after, offset, ink);
    expect(delta).toEqual({ x: 0, y: 56 });
  });
});

describe('ink drawn after an undo', () => {
  it('makes a new anchored block when the last one is gone', () => {
    const root = page(['Some typed words to draw on']);
    root.dataset.blockId = 'typed';
    const held = new Map<string, unknown>();
    const layer = { upsert: (b: { id: string }) => held.set(b.id, b), block: (id: string) => held.get(id) ?? null };
    const host = {
      viewport: { get: () => ({ viewport: root, toWorld: (x: number, y: number) => ({ x, y }) }) },
      layer: { get: () => layer },
    } as unknown as InkHost;
    const surface = {
      cameraNow: () => ({ viewport: { x: 0, y: 0 }, zoom: 1, scrollX: 0, scrollY: 0 }),
    } as unknown as InkSurface;
    const points = [
      { x: 20, y: 10 },
      { x: 60, y: 14 },
    ];
    const stroke = { id: 's', block: '', tool: 'pen', width: 2, startTime: 0, points } as unknown as InkStroke;
    const first = anchorStrokes(host, surface, [stroke])!;
    // A stroke right after joins the same block.
    expect(anchorStrokes(host, surface, [stroke])).toMatchObject({ block: first.block, edits: [] });
    // Undo takes the block off the page.
    held.clear();
    const again = anchorStrokes(host, surface, [stroke])!;
    expect(again.block).not.toBe(first.block);
    expect(again.edits).toHaveLength(1);
  });
});
