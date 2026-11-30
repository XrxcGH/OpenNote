// Free space on a freeform page: where a new floating block can go without covering the title or a block that is
// already there.
import type { MountedPage } from '../mount';

/** The gap kept between a new block and what it goes under. */
export const KEEP_BELOW = 24;

/** The size of a new block's footprint that must not land on a block already there (a file card, a small picture). */
const FOOTPRINT = { w: 320, h: 96 };

/** A block's box in world pixels. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Layer = Pick<MountedPage, 'layer'>['layer'];

/**
 * The stacks of inserts still waiting for the shell's answer, per page layer. Another paste that places in that
 * time must keep clear of their boxes too, or pastes in quick succession land on each other (walk 15 N-ATTACH).
 */
const pending = new WeakMap<Layer, Set<FreeStack>>();

function live(layer: Layer): Set<FreeStack> {
  let set = pending.get(layer);
  if (!set) pending.set(layer, (set = new Set()));
  return set;
}

function reservedBoxes(layer: Layer): Box[] {
  return [...(pending.get(layer) ?? [])].flatMap((stack) => [...stack.boxes()]);
}

/**
 * `y`, or the first y below the blocks that a block at `x`, `y` would cover. So a new block never hides one. `also`
 * holds boxes the page doesn't show yet, such as the blocks placed before this one in the same insert.
 */
export function clearOfBlocks(
  mounted: Pick<MountedPage, 'layer'>,
  x: number,
  y: number,
  footprint: { w: number; h: number } = FOOTPRINT,
  also: readonly Box[] = [],
): number {
  const shown = mounted.layer
    .blocks()
    .map((block) => mounted.layer.view(block.id)?.measure())
    .filter((box): box is NonNullable<typeof box> => !!box && box.w > 0 && box.h > 0);
  const boxes = [...shown, ...reservedBoxes(mounted.layer), ...also].sort((a, b) => a.y - b.y);
  let top = y;
  for (const box of boxes) {
    const covers = box.x < x + footprint.w && box.x + box.w > x && box.y < top + footprint.h && box.y + box.h > top;
    if (covers) top = box.y + box.h + KEEP_BELOW;
  }
  return top;
}

/**
 * The free spots for a run of new floating blocks that one insert adds, such as pasted pictures and files, or
 * dropped ones (walk 13 T2-E02-11). Each goes at its point, or below every block it would cover. That counts the
 * blocks already there and the ones placed before it. So no kind of insert lands on a recording or another block.
 */
export class FreeStack {
  private readonly placed: Box[] = [];

  constructor(private readonly mounted: Pick<MountedPage, 'layer'>) {
    live(mounted.layer).add(this);
  }

  /** The boxes this stack has placed and the page may not show yet. */
  boxes(): readonly Box[] {
    return this.placed;
  }

  /** Ends the hold: the blocks now show on the page (or the insert failed). Safe to call again. */
  release(): void {
    live(this.mounted.layer).delete(this);
  }

  /** The y for a block of `footprint` at `x`, `y` or below; the block then counts as placed. */
  place(x: number, y: number, footprint: { w: number; h: number } = FOOTPRINT): number {
    const top = clearOfBlocks(this.mounted, x, y, footprint, this.placed);
    this.placed.push({ x, y: top, w: footprint.w, h: footprint.h });
    return top;
  }
}

/** One rem in CSS pixels, so a footprint grows with the text size. */
export function remPx(): number {
  if (typeof document === 'undefined') return 16;
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

/** The first world y under the title band, so a new block never covers the page title. */
export function belowTitle(mounted: Pick<MountedPage, 'title' | 'viewport'>): number {
  const band = mounted.title?.element.getBoundingClientRect();
  if (!band || band.height === 0) return 0;
  return mounted.viewport.toWorld(band.left, band.bottom).y + KEEP_BELOW;
}

/** The gap kept between a new box and the right edge of the page area. */
const EDGE_GAP = 8;

/**
 * `x`, moved left so a new box at least `w` wide ends inside the page area the viewport shows. A press near the
 * right edge would otherwise start a box that the edge cuts off. It never goes left of the area's left edge.
 */
export function insideView(mounted: Pick<MountedPage, 'viewport'>, x: number, w: number): number {
  const { viewport } = mounted.viewport;
  if (viewport.clientWidth === 0) return x;
  const rect = viewport.getBoundingClientRect();
  const left = mounted.viewport.toWorld(rect.left, rect.top).x;
  const right = mounted.viewport.toWorld(rect.left + viewport.clientWidth, rect.top).x;
  return Math.max(left, Math.min(x, right - w - EDGE_GAP));
}
