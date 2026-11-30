// The page's text holds still while the properties chip's code loads (N-SAMPLER). On a narrow page area the chip
// takes a band of its own above the title. The band was only made once the chip's lazy code had drawn it. So the
// title and every block under it dropped 24 px a few frames after the page first showed. A press or a pointer that
// landed in those frames then met a different block: the sampler page's screenshot test flaked on it.
import { navigate } from '../../../app/location';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setCompactScreen } from '../../../shell/layout/paneActions';
import { renderApp, setViewport } from '../../../test';

afterEach(async () => {
  await setViewport(1280, 800);
});

const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));

/** How far the page's text box is below the top of its page area, or null while no page is drawn. */
function textTop(): number | null {
  const text = document.querySelector('[role="textbox"][aria-label="Page text"]');
  const area = text?.closest('[data-scope="page"]');
  if (!text || !area) return null;
  const box = text.getBoundingClientRect();
  if (box.width === 0 || box.height === 0) return null;
  return Math.round(box.top - area.getBoundingClientRect().top);
}

describe('the page text while the properties chip loads', () => {
  it.each([400, 600])('stays where it first showed at %i css px', async (width) => {
    await setViewport(width, 800);
    await renderApp();
    // The text's place in every frame the browser draws, from the page opening until the chip is in place.
    const tops: number[] = [];
    let watching = true;
    const watch = () => {
      if (!watching) return;
      const top = textTop();
      if (top !== null) tops.push(top);
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
    navigate({
      view: 'workspace',
      notebookId: 'n-biology' as never,
      sectionId: 's-lectures' as never,
      pageId: 'p-mitosis' as never,
    });
    await setCompactScreen('page');
    await vi.waitFor(() => expect(document.querySelector('[data-region="page-properties"] button')).toBeTruthy(), {
      timeout: 8000,
    });
    await frame();
    await frame();
    watching = false;
    expect(tops.length).toBeGreaterThan(1);
    expect(new Set(tops)).toEqual(new Set([textTop()]));
  });
});
