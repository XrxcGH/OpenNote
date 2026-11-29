// The focused Settings heading's ring lies inside the scroller, so no edge clips it (walk 13, VA-6).
import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { closeOverlay } from '../../shell/commandbar/overlays';
import { pressChord, renderApp, setViewport } from '../../test';

const emulate = (value: 'active' | 'none') =>
  cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value }] });

afterEach(async () => {
  closeOverlay();
  document.documentElement.style.fontSize = '';
  await emulate('none');
  await setViewport(1280, 800);
});

/** The heading's box grown by its outline: the ring's own box. */
function ringBox(heading: HTMLElement) {
  const style = getComputedStyle(heading);
  const grow = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
  const box = heading.getBoundingClientRect();
  return { left: box.left - grow, top: box.top - grow, right: box.right + grow, bottom: box.bottom + grow };
}

function expectRingInside(heading: HTMLElement) {
  const scroller = document.querySelector('main[class*="body"]') as HTMLElement;
  const area = scroller.getBoundingClientRect();
  const inner = {
    left: area.left + scroller.clientLeft,
    top: area.top + scroller.clientTop,
    right: area.left + scroller.clientLeft + scroller.clientWidth,
  };
  const ring = ringBox(heading);
  expect(ring.left, 'left').toBeGreaterThanOrEqual(inner.left);
  expect(ring.top, 'top').toBeGreaterThanOrEqual(inner.top);
  expect(ring.right, 'right').toBeLessThanOrEqual(inner.right);
}

describe('the focused Settings heading', () => {
  it.each([
    ['light', 'none'],
    ['forced colors', 'active'],
  ] as const)('keeps its ring inside the scroller at 640 px, text 2 x, %s', async (_name, forced) => {
    await setViewport(640, 800);
    document.documentElement.style.fontSize = '200%';
    await emulate(forced);
    await renderApp();
    await pressChord('Ctrl+,');
    const list = (await screen.findByRole('heading', { level: 1, name: 'Settings' })) as HTMLElement;
    await userEvent.keyboard('{Shift}');
    list.focus();
    expect(getComputedStyle(list).outlineStyle).not.toBe('none');
    expectRingInside(list);
    await userEvent.click(await screen.findByRole('link', { name: 'General' }));
    const section = (await screen.findByRole('heading', { level: 1, name: 'General' })) as HTMLElement;
    section.focus();
    expectRingInside(section);
  });

  it('keeps its ring inside the scroller in a wide window', async () => {
    await setViewport(1280, 800);
    await renderApp();
    await pressChord('Ctrl+,');
    const section = (await screen.findByRole('heading', { level: 1 })) as HTMLElement;
    section.focus();
    expectRingInside(section);
  });
});
