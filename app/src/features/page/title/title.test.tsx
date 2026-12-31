// A title of one long word wraps inside the page column (walk 12 T2-E02-4): with no place to break, it ran past the
// right edge and under the scrollbar.
import { afterEach, describe, expect, it } from 'vitest';
import { textPageFixture } from '../test/fixtures';
import { cleanupPages, renderPage } from '../test/harness';
import { createTitle } from './title';

afterEach(() => cleanupPages());

describe('the page title', () => {
  it('breaks an unbroken long word inside its band', async () => {
    const title = `${'A'.repeat(120)} ${'B'.repeat(119)}`;
    const page = await renderPage({ fixture: textPageFixture('Text') });
    const band = createTitle(page.viewport.world, {
      title,
      changed: null,
      readOnly: false,
      send: () => undefined,
      enterPage: () => undefined,
    });
    const right =
      band.element.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(band.element).paddingRight);
    expect(band.textbox.getBoundingClientRect().right).toBeLessThanOrEqual(right + 1);
    expect(band.heading.scrollWidth).toBeLessThanOrEqual(band.heading.clientWidth + 1);
    expect(band.element.scrollWidth).toBeLessThanOrEqual(band.element.clientWidth + 1);
    band.destroy();
  });

  it('hands over a title typed just before the page closes, once', async () => {
    const page = await renderPage({ fixture: textPageFixture('Text') });
    const sent: string[] = [];
    const band = createTitle(page.viewport.world, {
      title: 'Before',
      changed: null,
      readOnly: false,
      send: (title) => void sent.push(title),
      enterPage: () => undefined,
    });
    expect(band.waiting()).toBe(false);
    band.textbox.textContent = 'After';
    band.textbox.dispatchEvent(new InputEvent('input'));
    expect(band.waiting()).toBe(true);
    expect(band.take()).toBe('After');
    expect(band.take()).toBeNull();
    band.destroy();
    expect(sent).toEqual([]);
  });
});
