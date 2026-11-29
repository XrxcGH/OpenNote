// The properties pill never covers another control, in a small window with a page open (walk 12, T3-E07-2, VB-2).
import { navigate } from '../../../app/location';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCompactScreen } from '../../../shell/layout/paneActions';
import { renderApp, setViewport } from '../../../test';

afterEach(async () => {
  document.documentElement.style.fontSize = '';
  await setViewport(1280, 800);
});

/** The controls other than the pill whose boxes meet the pill's. */
function covered(): string[] {
  const host = document.querySelector('[data-region="page-properties"]')!;
  const pill = host.querySelector('button')!.getBoundingClientRect();
  const out: string[] = [];
  for (const el of document.querySelectorAll('button, [role="tab"], a, input, [role="textbox"], h1')) {
    if (host.contains(el)) continue;
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    const w = Math.min(box.right, pill.right) - Math.max(box.left, pill.left);
    const h = Math.min(box.bottom, pill.bottom) - Math.max(box.top, pill.top);
    if (w > 1 && h > 1)
      out.push(
        `${el.tagName}[${el.getAttribute('aria-label') ?? el.textContent?.slice(0, 20)}] ${Math.round(w)}x${Math.round(h)}`,
      );
  }
  return out;
}

describe('the properties pill in a small window', () => {
  it.each([
    [640, 400, 2],
    [300, 900, 2],
    [600, 900, 1],
  ])('covers no control at %i x %i css px with text at %i x', async (width, height, scale) => {
    await setViewport(width, height);
    document.documentElement.style.fontSize = `${scale * 100}%`;
    await renderApp();
    navigate({
      view: 'workspace',
      notebookId: 'n-biology' as never,
      sectionId: 's-lectures' as never,
      pageId: 'p-mitosis' as never,
    });
    await setCompactScreen('page');
    await new Promise((done) => setTimeout(done, 600));
    await vi.waitFor(() => expect(document.querySelector('[data-region="page-properties"] button')).toBeTruthy(), {
      timeout: 8000,
    });
    expect(covered()).toEqual([]);
  });
});
