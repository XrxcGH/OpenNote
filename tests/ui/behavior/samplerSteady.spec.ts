// The sampler page at the compact size draws the same way every time it opens (N-SAMPLER). Its screenshot flaked.
// The properties chip's band came in a few frames after the text, so the text dropped 24 px under a pointer. That
// pointer then met the heading on some runs and a block's grip on others. Each round here opens the page the way the
// screenshot does and reads where the text box sits in every frame the browser draws.

import { expect, test } from '../fixtures';
import { loadScreens, openScreen } from '../screens';

const screens = await loadScreens();
const editing = screens.find((screen) => screen.id === 'page.sampler.editing')!;

test('the sampler text never moves after it is first drawn at the compact size', async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    const tops: number[] = [];
    (window as unknown as { __textTops: number[] }).__textTops = tops;
    const watch = () => {
      const text = document.querySelector('[role="textbox"][aria-label="Page text"]');
      const area = text?.closest('[data-scope="page"]');
      const box = text?.getBoundingClientRect();
      if (area && box && box.height > 0) {
        const top = Math.round(box.top - area.getBoundingClientRect().top);
        if (tops.at(-1) !== top) tops.push(top);
      }
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  });
  const rounds: number[][] = [];
  for (let round = 0; round < 6; round += 1) {
    await openScreen(page, editing, { size: 'compact', theme: 'light' });
    rounds.push(await page.evaluate(() => (window as unknown as { __textTops: number[] }).__textTops));
  }
  // One place per round, the same in every round.
  expect(rounds.map((tops) => tops.length)).toEqual(rounds.map(() => 1));
  expect(new Set(rounds.flat()).size).toBe(1);
});
