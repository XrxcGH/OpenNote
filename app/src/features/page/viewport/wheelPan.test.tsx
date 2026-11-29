// A zoomed page pans sideways with a real wheel (walk 12, T1-E03-2): a tilt wheel or touchpad's sideways delta,
// and Shift with the wheel, move the page left and right once it is wider than the window.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createViewport } from './viewport';
import type { PageViewport } from './viewport';

let host: HTMLElement;
let viewport: PageViewport;

const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  Object.assign(host.style, { position: 'fixed', left: '0', top: '0', width: '800px', height: '600px' });
  viewport = createViewport(host, { viewport: '', world: '', underlay: '' });
  // A page of flowing text: as wide as the window, no room to its right.
  viewport.setContent({ w: 780, h: 1200, floating: false });
  await frame();
  await frame();
  viewport.setZoom(4, { x: 0, y: 0 });
  await frame();
});

afterEach(() => {
  viewport.destroy();
  host.remove();
});

describe('sideways panning at 400%', () => {
  it('has room to pan', () => {
    const scroller = viewport.viewport;
    expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth * 3);
  });

  it('pans with a sideways wheel delta', async () => {
    await userEvent.wheel(viewport.viewport, { delta: { x: 120 } });
    await expect.poll(() => viewport.viewport.scrollLeft).toBeGreaterThan(0);
  });

  it('pans with Shift and the wheel', async () => {
    await userEvent.keyboard('{Shift>}');
    await userEvent.wheel(viewport.viewport, { delta: { y: 120 } });
    await userEvent.keyboard('{/Shift}');
    await expect.poll(() => viewport.viewport.scrollLeft).toBeGreaterThan(0);
  });
});
