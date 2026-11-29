// The properties pill stays below the title bar in every view and width (walk 13, VB-4, with VB-2).
import { navigate } from '../../../app/location';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCompactScreen } from '../../../shell/layout/paneActions';
import { renderApp, setViewport } from '../../../test';

afterEach(async () => {
  document.documentElement.style.fontSize = '';
  document.documentElement.removeAttribute('data-density');
  await setViewport(1280, 800);
});

const settle = () => new Promise((done) => setTimeout(done, 500));

/** The pill's top edge minus the title bar's bottom edge, or null when no pill is shown. */
function gap(): number | null {
  const host = document.querySelector<HTMLElement>('[data-region="page-properties"]');
  const button = host?.querySelector('button');
  if (!host || !button || getComputedStyle(host).visibility === 'hidden') return null;
  const box = button.getBoundingClientRect();
  if (box.width === 0 || box.height === 0) return null;
  const bar = document.querySelector('[data-region="titleBar"]')!.getBoundingClientRect();
  return box.top - bar.bottom;
}

describe('the properties pill and the title bar', () => {
  const widths = [300, 600, 1280];
  it.each(widths)('stays below the title bar in every view at %i css px, text 2 x, touch', async (width) => {
    await setViewport(width, 900);
    document.documentElement.style.fontSize = '200%';
    document.documentElement.setAttribute('data-density', 'touch');
    await renderApp();
    navigate({
      view: 'workspace',
      notebookId: 'n-biology' as never,
      sectionId: 's-lectures' as never,
      pageId: 'p-mitosis' as never,
    });
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-region="page-properties"] button')).toBeTruthy(), {
      timeout: 8000,
    });
    // The page view.
    await setCompactScreen('page');
    await settle();
    expect(gap() ?? 0, 'page').toBeGreaterThanOrEqual(0);
    // The list views over the open page, then home.
    for (const screen of ['pages', 'notebooks'] as const) {
      await setCompactScreen(screen);
      await settle();
      expect(gap() ?? 0, screen).toBeGreaterThanOrEqual(0);
    }
    navigate({ view: 'workspace', notebookId: null, sectionId: null, pageId: null });
    await settle();
    expect(gap() ?? 0, 'home').toBeGreaterThanOrEqual(0);
    navigate({ view: 'settings', section: 'general' });
    await settle();
    expect(gap() ?? 0, 'settings').toBeGreaterThanOrEqual(0);
  });
});
