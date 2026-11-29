// Page layout and the title band in a real browser.
// - A floating text box without a width is 120 to 600 units wide.
// - The flow column fits 320 CSS px with nothing scrolling sideways.
// - A press on empty freeform page places a caret that disappears unsaved if nothing is typed.
// - The compact Reading view, and the title's typing and Enter.
import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { initFlags } from '../../../app/flags';
import { createMemoryPageService } from '../../../services/pages/memory';
import type { PageFixture } from '../../../services/pages/memory';
import type { BlockId, BlockJson } from '../../../services/pages/types';
import { mountPage } from '../mount';
import type { MountedPage, MountOptions } from '../mount';
import { readingLock } from '../qol/stores';
import { textPageFixture } from '../test/fixtures';

const shown: { mounted: MountedPage; container: HTMLElement }[] = [];

afterEach(async () => {
  for (const { mounted, container } of shown.splice(0)) {
    await mounted.destroy();
    container.remove();
  }
});

async function open(fixture: PageFixture, width = 800, options: Partial<MountOptions> = {}) {
  initFlags('dev', { 'page.editor': true });
  const service = createMemoryPageService([fixture]);
  const page = await service.open(fixture.page.id, { viewport: null });
  const container = document.body.appendChild(document.createElement('div'));
  Object.assign(container.style, { position: 'fixed', left: '0', top: '0', width: `${width}px`, height: '500px' });
  const mounted = mountPage(container, page, {
    classNames: { viewport: '', world: '', underlay: '' },
    shown: false,
    ...options,
  });
  shown.push({ mounted, container });
  return { mounted, service, page };
}

function floatingPage(blocks: { markdown: string; x: number; y: number; w?: number }[]): PageFixture {
  const base = textPageFixture('').page;
  return {
    page: {
      ...base,
      blocks: blocks.map((block, i): BlockJson => ({
        id: `01k6f0000000000000000t000${i}`,
        type: 'text',
        order: `a${i}`,
        created: base.created,
        modified: base.created,
        frame: { x: block.x, y: block.y, ...(block.w === undefined ? {} : { w: block.w }) },
        data: { markdown: block.markdown },
      })),
    },
  };
}

const width = (mounted: MountedPage, index: number) =>
  mounted.layer.view(mounted.layer.blocks()[index]!.id)!.element.getBoundingClientRect().width;

describe('page layout', () => {
  it('sizes a floating text box without a width to its content, from 120 to 600 units', async () => {
    const long = 'A long line that keeps going well past six hundred units of width. '.repeat(4);
    const { mounted } = await open(
      floatingPage([
        { markdown: 'Hi', x: 40, y: 40 },
        { markdown: long, x: 40, y: 120 },
        { markdown: 'Set', x: 40, y: 400, w: 60 },
      ]),
    );
    expect(width(mounted, 0)).toBe(120);
    expect(width(mounted, 1)).toBe(600);
    expect(width(mounted, 2)).toBe(120);
  });

  it('fits the flow column into 320 CSS px with nothing scrolling sideways', async () => {
    const markdown = 'Photosynthesis turns light into sugar in the leaves of green plants. '.repeat(20);
    const { mounted } = await open(textPageFixture(markdown), 320);
    await expect.poll(() => mounted.viewport.viewport.clientWidth).toBeGreaterThan(0);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const { viewport } = mounted.viewport;
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
    expect(mounted.flow.element.getBoundingClientRect().width).toBeLessThanOrEqual(288 + 1);
  });

  it('takes the room to the right back when the window narrows and no block leaves the column', async () => {
    const markdown = 'Photosynthesis turns light into sugar in the leaves of green plants. '.repeat(20);
    const { mounted } = await open(textPageFixture(markdown), 1240);
    const { viewport } = mounted.viewport;
    await expect.poll(() => viewport.clientWidth).toBeGreaterThan(0);
    shown[0]!.container.style.width = '700px';
    await new Promise((resolve) => setTimeout(resolve, 150));
    await expect.poll(() => viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
  });

  it('keeps room to the right for a block past the column', async () => {
    const { mounted } = await open(floatingPage([{ markdown: 'far', x: 2000, y: 40, w: 200 }]), 800);
    const { viewport } = mounted.viewport;
    await expect.poll(() => viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth + 100);
  });

  it('keeps a page of text with an ink layer from scrolling sideways', async () => {
    const fixture = textPageFixture('Chromosomes line up at the equator of the cell.');
    const layer: BlockJson = {
      id: '01k6f00000000000000000k001',
      type: 'ink',
      order: 'zz',
      created: fixture.page.created,
      modified: fixture.page.created,
      frame: { x: 0, y: 0 },
      data: { role: 'layer' },
    };
    const { mounted } = await open({ page: { ...fixture.page, blocks: [...fixture.page.blocks, layer] } }, 480);
    await expect.poll(() => mounted.viewport.viewport.clientWidth).toBeGreaterThan(0);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const { viewport } = mounted.viewport;
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
  });

  it('places a caret where the page is pressed, and drops it unsaved when nothing is typed', async () => {
    const { mounted, service, page } = await open(textPageFixture('First'));
    const before = mounted.layer.blocks().length;
    mounted.layout.pressEmpty({ x: 300, y: 300 });
    expect(mounted.layer.blocks()).toHaveLength(before + 1);
    const caret = mounted.layer.blocks().find((block) => block.frame?.x === 300)!;
    expect(caret.frame).toEqual({ x: 300, y: 288 });
    expect(document.activeElement).toBe(mounted.layer.view(caret.id)!.editRoot);
    (document.activeElement as HTMLElement).blur();
    await expect.poll(() => mounted.layer.blocks().length).toBe(before);
    expect(service.sent(page.id)).toEqual([]);
  });

  it('shows floating blocks in reading order in one column in the compact Reading view', async () => {
    const fixture = floatingPage([
      { markdown: 'Right', x: 400, y: 40 },
      { markdown: 'Left', x: 40, y: 44 },
    ]);
    const { mounted } = await open(fixture, 400, { compact: true });
    expect(mounted.layout.reading()).toBe(true);
    const [first, second] = mounted.layer.blocks().map((block) => mounted.layer.view(block.id)!.element);
    expect(first!.textContent).toBe('Left');
    expect(first!.getBoundingClientRect().bottom).toBeLessThanOrEqual(second!.getBoundingClientRect().top);
    const canvas = mounted.viewport.world.querySelector('button')!;
    expect(canvas.textContent).toBe('Canvas');
    canvas.click();
    expect(mounted.layout.reading()).toBe(false);
    expect(canvas.textContent).toBe('Reading view');
    expect(second!.getBoundingClientRect().left).toBeGreaterThan(first!.getBoundingClientRect().right);
  });
});

describe('a new text box', () => {
  it('moves a caret pressed near the right edge left, so its box stays inside the page area (VB-185)', async () => {
    const { mounted } = await open(textPageFixture('First'));
    await expect.poll(() => mounted.viewport.viewport.clientWidth).toBeGreaterThan(0);
    const { viewport } = mounted.viewport;
    const rect = viewport.getBoundingClientRect();
    const edge = mounted.viewport.toWorld(rect.left + viewport.clientWidth - 20, rect.top + 300);
    mounted.layout.pressEmpty(edge);
    const caret = mounted.layer.blocks().find((block) => block.frame?.x !== undefined && block.data.markdown === '')!;
    const box = mounted.layer.view(caret.id)!.element.getBoundingClientRect();
    expect(box.right).toBeLessThanOrEqual(rect.left + viewport.clientWidth);
    expect(caret.frame!.x).toBeLessThan(edge.x);
  });

  it('goes under the title, not on it (A1-A07-5)', async () => {
    const { mounted } = await open(textPageFixture('First'), 800, {
      title: { text: 'A long page title', changed: null },
    });
    const band = mounted.title!.element.getBoundingClientRect();
    const before = new Set(mounted.layer.blocks().map((block) => block.id));
    mounted.layout.newTextBox();
    const added = mounted.layer.blocks().find((block) => !before.has(block.id))!;
    expect(added.frame!.y!).toBeGreaterThanOrEqual(mounted.viewport.toWorld(0, band.bottom).y);
  });

  it('adds no text box while the page is locked for reading (A2-A08-2)', async () => {
    const { mounted } = await open(textPageFixture('First'));
    const before = mounted.layer.blocks().length;
    readingLock.set(true);
    try {
      mounted.layout.newTextBox();
      mounted.layout.pressEmpty({ x: 300, y: 300 });
      expect(mounted.layer.blocks()).toHaveLength(before);
    } finally {
      readingLock.set(false);
    }
    mounted.layout.newTextBox();
    expect(mounted.layer.blocks()).toHaveLength(before + 1);
  });
});

describe('the title band', () => {
  it('is a heading named by its text, sends typing as the page title, and Enter moves into the page', async () => {
    const { mounted, service, page } = await open(textPageFixture('Body text'), 800, {
      title: { text: 'Leaves', changed: null },
    });
    const title = mounted.title!;
    expect(title.heading.tagName).toBe('H1');
    expect(title.textbox.getAttribute('role')).toBe('textbox');
    expect(title.textbox.getAttribute('aria-placeholder')).toBe('Untitled page');
    title.textbox.focus();
    await userEvent.keyboard('{End} and roots');
    await userEvent.keyboard('{Enter}');
    const edits = service.sent(page.id).flatMap((batch) => batch.edits);
    expect(edits).toContainEqual({ edit: 'setPage', title: 'Leaves and roots' });
    const first = mounted.layer.blocks()[0]!.id;
    expect(document.activeElement).toBe(mounted.layer.view(first)!.editRoot);
    expect(title.textbox.textContent).toBe('Leaves and roots');
  });
});

describe('the page’s width at a zoom', () => {
  it('lets a zoomed page pan sideways to handwriting past the reflowed text (walk 12, T1-E03-2)', async () => {
    const fixture = textPageFixture('Chromosomes line up at the equator of the cell.');
    const id = '01k6f00000000000000000k001';
    const layer: BlockJson = {
      id,
      type: 'ink',
      order: 'zz',
      created: fixture.page.created,
      modified: fixture.page.created,
      frame: { x: 0, y: 0 },
      data: { role: 'layer' },
    };
    // A page of its own: a page's zoom and place are remembered, and the other tests open the fixture's page at 100%.
    const own = { ...fixture.page, id: '01k6f0000000000000000p0e32', blocks: [...fixture.page.blocks, layer] };
    const { mounted } = await open({ page: own }, 800);
    const { viewport } = mounted.viewport;
    await expect.poll(() => viewport.clientWidth).toBeGreaterThan(0);
    const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // What the ink view does when strokes reach 700 units in: its slot takes their size (surface.ts growWorld).
    const slot = mounted.layer.view(id as BlockId)?.element as HTMLElement;
    Object.assign(slot.style, { minWidth: '748px', minHeight: '348px' });
    slot.dataset.inkRight = '700';
    await frames();
    // At 100% the handwriting fits the window: no sideways scroll bar.
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
    mounted.viewport.setZoom(4, { x: 0, y: 0 });
    await frames();
    await frames();
    // At 400% the text reflows to the window, and the handwriting stays where it was drawn: the page reaches it.
    expect(viewport.scrollWidth).toBeGreaterThanOrEqual(700 * 4);
    await userEvent.wheel(viewport, { delta: { x: 120 } });
    await expect.poll(() => viewport.scrollLeft).toBeGreaterThan(0);
  });
});
