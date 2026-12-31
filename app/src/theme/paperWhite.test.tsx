// checks-disable-file brand-consistency: the test compares a computed color with the light theme's text color
import { afterEach, expect, it } from 'vitest';
import { renderApp } from '../test';

afterEach(() => {
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.pageColor;
});

it('gives a paper-white page in the dark theme the light theme’s text color', async () => {
  const { container } = await renderApp();
  document.documentElement.dataset.theme = 'dark';
  document.documentElement.dataset.pageColor = 'paper';
  const page = () => container.ownerDocument.querySelector('[data-region="page"]');
  await expect.poll(() => page()).toBeTruthy();
  expect(getComputedStyle(page()!).color).toBe('rgb(43, 37, 33)');
});
