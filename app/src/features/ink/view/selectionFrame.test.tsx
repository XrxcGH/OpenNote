// T3-4: the lasso's actions exist only while something is selected; with nothing selected the frame (and so every
// action in it) is not displayed, which also takes it out of the accessibility tree. With a selection the actions show.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initFlags } from '../../../app/flags';
import { makeStroke } from '../geometry/fixtures';
import type { InkHost, InkSelection } from './host';
import { attachSelectionFrame, createFrameTool } from './selection';
import { chooseTool } from './state';
import type { InkSurface } from './surface';
import './view.module.css';

let selection: InkSelection = { blocks: [], strokes: [] };
const listeners = new Set<() => void>();
const stroke = makeStroke('s1', [
  { x: 10, y: 10 },
  { x: 60, y: 40 },
]);
const chrome = document.createElement('div');

const host = {
  selection: {
    get: () => selection,
    subscribe: (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn)),
  },
  layer: { get: () => null, subscribe: () => () => undefined },
  handwriting: { recognize: () => Promise.resolve(null), tidy: () => Promise.resolve(null) },
} as unknown as InkHost;
const surface = {
  chrome,
  parts: { viewport: { viewport: chrome, world: chrome } },
  strokes: (ids: readonly string[]) => (ids.includes('s1') ? [stroke] : []),
  cameraNow: () => ({ zoom: 1, scrollX: 0, scrollY: 0 }),
  onChange: () => () => undefined,
} as unknown as InkSurface;

afterEach(() => chrome.replaceChildren());

describe('the lasso frame', () => {
  it('shows no action while nothing is selected, and the actions once something is', () => {
    document.body.append(chrome);
    selection = { blocks: [], strokes: [] };
    const frame = attachSelectionFrame(host, surface);
    const actions = [...chrome.querySelectorAll<HTMLElement>('[data-ink-action]')];
    expect(actions.length).toBeGreaterThan(3);
    for (const action of actions) expect(action.checkVisibility()).toBe(false);
    selection = { blocks: [], strokes: ['s1'] };
    listeners.forEach((fn) => fn());
    // Some actions need more than one stroke or a made group, a link, a table-shaped selection, or a curve.
    const needsMore = new Set(['table', 'group', 'ungroup', 'unlink', 'curveAdd', 'curveRemove', 'curveToggle']);
    for (const action of actions) {
      const shown = action.getBoundingClientRect().width > 0;
      expect(shown, action.dataset.inkAction).toBe(!needsMore.has(action.dataset.inkAction ?? ''));
    }
    expect(chrome.querySelector('[data-ink-action="delete"]')).not.toBeNull();
    frame.stop();
    chrome.remove();
  });
});

describe('the lasso bar and the page title', () => {
  it('goes below a selection that sits under the title, so the bar does not cover it', () => {
    document.body.append(chrome);
    const low = makeStroke('low', [
      { x: 10, y: 1000 },
      { x: 60, y: 1030 },
    ]);
    const lowSurface = {
      ...surface,
      strokes: (ids: readonly string[]) => (ids.includes('low') ? [low] : []),
    } as unknown as InkSurface;
    const bar = () => chrome.querySelector<HTMLElement>('[data-ink-selection-bar]');
    selection = { blocks: [], strokes: ['low'] };
    const frame = attachSelectionFrame(host, lowSurface);
    expect(bar()?.hasAttribute('data-below')).toBe(false);
    const band = document.createElement('div');
    band.style.cssText = 'position:absolute;inset-block-start:0;block-size:1010px';
    const heading = document.createElement('h1');
    heading.dataset.pageTitle = '';
    band.append(heading);
    chrome.append(band);
    listeners.forEach((fn) => fn());
    expect(bar()?.hasAttribute('data-below')).toBe(true);
    frame.stop();
    chrome.remove();
    selection = { blocks: [], strokes: [] };
  });
});

describe('the lasso bar and the drawing aids', () => {
  it('stays above a protractor shown after it (walk 9, T1-D03-9)', () => {
    document.body.append(chrome);
    selection = { blocks: [], strokes: ['s1'] };
    const frame = attachSelectionFrame(host, surface);
    const aid = document.createElement('div');
    aid.style.cssText = 'position:absolute;inset:0';
    chrome.append(aid);
    const bar = chrome.querySelector<HTMLElement>('[data-ink-selection-bar]')!;
    const action = bar.querySelector<HTMLElement>('[data-ink-action]:not([hidden])')!;
    const box = action.getBoundingClientRect();
    expect(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)).toBe(action);
    frame.stop();
    chrome.remove();
    selection = { blocks: [], strokes: [] };
  });
});

describe('Rotate 90 degrees on the lasso bar', () => {
  it('turns the selection a quarter turn about its center (walk 9, T1-D03-4)', async () => {
    document.body.append(chrome);
    const transform = vi.fn((..._args: unknown[]) => Promise.resolve(true));
    const turning = {
      ...surface,
      transform,
      endPreview: () => undefined,
      index: { all: () => [stroke], query: () => [stroke] },
    } as unknown as InkSurface;
    selection = { blocks: [], strokes: ['s1'] };
    const frame = attachSelectionFrame(host, turning);
    const rotate = chrome.querySelector<HTMLButtonElement>('[data-ink-action="rotate"]');
    expect(rotate?.textContent).toBe('Rotate 90 degrees');
    rotate!.click();
    await vi.waitFor(() => expect(transform).toHaveBeenCalled());
    const [ids, matrix] = transform.mock.calls[0]! as [string[], number[]];
    expect(ids).toEqual(['s1']);
    // A quarter turn about the center of the box from (10, 10) to (60, 40), which is (35, 25).
    const [a, b, c, d, e, f] = matrix;
    const turn = (x: number, y: number) => ({ x: a! * x + c! * y + e!, y: b! * x + d! * y + f! });
    expect(turn(35, 25).x).toBeCloseTo(35);
    expect(turn(35, 25).y).toBeCloseTo(25);
    expect(turn(60, 25).x).toBeCloseTo(35);
    expect(Math.abs(turn(60, 25).y - 25)).toBeCloseTo(25);
    frame.stop();
    chrome.remove();
    selection = { blocks: [], strokes: [] };
  });
});

describe('a text box under the lasso', () => {
  const block = { id: 'b', type: 'text', frame: { x: 784, y: 502 } };
  const boxHost = {
    ...host,
    viewport: { get: () => null },
    layer: {
      get: () => ({
        blocks: () => [block],
        block: () => block,
        upsert: () => undefined,
        view: () => ({ element: document.createElement('div'), measure: () => ({ x: 784, y: 502, w: 114, h: 160 }) }),
      }),
      subscribe: () => () => undefined,
    },
  } as unknown as InkHost;

  it('turns about its center and stays upright on Rotate 90 degrees, and still moves with an arrow key', async () => {
    document.body.append(chrome);
    const transform = vi.fn((..._args: unknown[]) => Promise.resolve(true));
    const moving = {
      ...surface,
      transform,
      endPreview: () => undefined,
      index: { all: () => [], query: () => [] },
    } as unknown as InkSurface;
    selection = { blocks: ['b'], strokes: [], lasso: [] };
    const frame = attachSelectionFrame(boxHost, moving);
    const framed = async (call: number) => {
      await vi.waitFor(() => expect(transform).toHaveBeenCalledTimes(call + 1));
      const edits = transform.mock.calls[call]![2] as { frame: { x: number; y: number } }[];
      return edits[0]!.frame;
    };
    chrome.querySelector<HTMLButtonElement>('[data-ink-action="rotate"]')!.click();
    const turned = await framed(0);
    expect(turned.x).toBeCloseTo(784);
    expect(turned.y).toBeCloseTo(502);
    chrome
      .querySelector<HTMLElement>('[data-ink-move]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(await framed(1)).toEqual({ x: 785, y: 502 });
    frame.stop();
    chrome.remove();
    selection = { blocks: [], strokes: [] };
  });
});

describe('a text box selected alone (Beta 6, owner bugs 5 and 8)', () => {
  const box = document.createElement('div');
  const boxHost = {
    ...host,
    viewport: { get: () => null },
    layer: {
      get: () => ({
        blocks: () => [{ id: 'b', type: 'text', frame: { x: 20, y: 20 } }],
        block: () => ({ id: 'b', type: 'text', frame: { x: 20, y: 20 } }),
        view: () => ({ element: box, measure: () => ({ x: 20, y: 20, w: 120, h: 40 }) }),
      }),
      subscribe: () => () => undefined,
    },
  } as unknown as InkHost;
  const shown = (name: string) =>
    chrome.querySelector<HTMLElement>(`[data-ink-action="${name}"]`)!.getBoundingClientRect().width > 0;
  const group = () => chrome.querySelector<HTMLElement>('[data-ink-selection]')!;

  afterEach(() => {
    chooseTool('select');
    selection = { blocks: [], strokes: [] };
  });

  it('gets the frame while a draw tool is active, with Delete and without the ink-only actions', () => {
    document.body.append(chrome);
    chooseTool('pen');
    selection = { blocks: ['b'], strokes: [] };
    const frame = attachSelectionFrame(boxHost, surface);
    expect(group().style.display).toBe('');
    expect(shown('delete')).toBe(true);
    expect(shown('recolor')).toBe(false);
    expect(shown('thicker')).toBe(false);
    // Select and type keeps Phase 4's own chrome for a block it selected.
    chooseTool('select');
    expect(group().style.display).toBe('none');
    frame.stop();
    chrome.remove();
  });

  it('hands a finger the frame to drag, and the bar and a palm to the palm filter', () => {
    document.body.append(chrome);
    chooseTool('pen');
    selection = { blocks: ['b'], strokes: [] };
    const frame = attachSelectionFrame(boxHost, surface);
    const mover = chrome.querySelector<HTMLElement>('[data-ink-move]')!;
    const remove = chrome.querySelector<HTMLElement>('[data-ink-action="delete"]')!;
    chrome.dataset.inkChrome = '';
    const tool = createFrameTool(() => frame);
    const press = (target: Element, pointerType: string, width = 10) =>
      ({
        target,
        pointerType,
        width,
        height: width,
        button: 0,
        pointerId: 1,
        clientX: 30,
        clientY: 30,
      }) as unknown as PointerEvent;
    expect(tool.priority).toBeGreaterThan(100);
    expect(tool.accepts(press(mover, 'touch'), {} as never)).toBe(true);
    expect(tool.accepts(press(mover, 'touch', 40), {} as never)).toBe(false);
    expect(tool.accepts(press(remove, 'touch'), {} as never)).toBe(false);
    expect(tool.accepts(press(remove, 'pen'), {} as never)).toBe(true);
    // A press on the bar leaves the pointer with its button; a drag keeps it.
    const capture = vi.fn();
    tool.down(press(remove, 'pen'), { capture } as never);
    expect(capture).not.toHaveBeenCalled();
    tool.down(press(mover, 'pen'), { capture } as never);
    expect(capture).toHaveBeenCalledWith(1);
    frame.stop();
    delete chrome.dataset.inkChrome;
    chrome.remove();
  });
});

describe('the lasso handles on a thin selection (A2-A09-5)', () => {
  it('leaves every resize handle on top, with the rewrap handle clear of them', () => {
    initFlags('dev', { 'ink.handwriting': true, 'intel.handwriting': true });
    chrome.style.cssText =
      'position:absolute;left:0;top:0;width:600px;height:300px;--space-1:2px;--space-2:4px;--space-3:8px;--space-4:12px;--space-5:16px';
    document.body.append(chrome);
    const line = makeStroke('line', [
      { x: 100, y: 100 },
      { x: 400, y: 110 },
    ]);
    const thin = {
      ...surface,
      strokes: (ids: readonly string[]) => (ids.includes('line') ? [line] : []),
    } as unknown as InkSurface;
    selection = { blocks: [], strokes: ['line'] };
    const frame = attachSelectionFrame(host, thin);
    // The bar is not under test, and unstyled it is tall enough to cover the top handles.
    chrome.querySelector<HTMLElement>('[data-ink-selection-bar]')!.style.display = 'none';
    const side = chrome.querySelector<HTMLElement>('[data-ink-side]')!;
    expect(side).not.toBeNull();
    const centerHit = (element: Element) => {
      const box = element.getBoundingClientRect();
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    };
    expect(centerHit(side)).toBe(side);
    for (const corner of ['nw', 'ne', 'se', 'sw']) {
      const handle = chrome.querySelector<HTMLElement>(`[data-ink-corner="${corner}"]`)!;
      expect(centerHit(handle), corner).toBe(handle);
    }
    frame.stop();
    chrome.remove();
    chrome.style.cssText = '';
    selection = { blocks: [], strokes: [] };
  });
});

describe('the lasso corner handles (VA-54)', () => {
  it('keep their small look but take a press a target size wide', () => {
    chrome.style.cssText = 'position:absolute;left:0;top:0;width:600px;height:400px;--space-5:16px;--target-size:32px';
    document.body.append(chrome);
    const box = makeStroke('box', [
      { x: 150, y: 150 },
      { x: 400, y: 300 },
    ]);
    const wide = {
      ...surface,
      strokes: (ids: readonly string[]) => (ids.includes('box') ? [box] : []),
    } as unknown as InkSurface;
    selection = { blocks: [], strokes: ['box'] };
    const frame = attachSelectionFrame(host, wide);
    chrome.querySelector<HTMLElement>('[data-ink-selection-bar]')!.style.display = 'none';
    for (const corner of ['nw', 'ne', 'se', 'sw']) {
      const handle = chrome.querySelector<HTMLElement>(`[data-ink-corner="${corner}"]`)!;
      const rect = handle.getBoundingClientRect();
      expect(rect.width, corner).toBeLessThanOrEqual(17);
      // 12 px out from the middle, away from the frame: inside a 32 px target, outside the 16 px dot.
      const out = corner.includes('w') ? -12 : 12;
      const hit = document.elementFromPoint(rect.left + rect.width / 2 + out, rect.top + rect.height / 2);
      expect(hit, corner).toBe(handle);
    }
    frame.stop();
    chrome.remove();
    chrome.style.cssText = '';
    selection = { blocks: [], strokes: [] };
  });
});
