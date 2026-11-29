// Every control in Settings, Pen and touch, is at least 24 by 24 css px in pointer layout (walk 12, T1-E03-4).
import { screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { closeOverlay } from '../../shell/commandbar/overlays';
import { pressChord, renderApp, setViewport } from '../../test';

afterEach(async () => {
  closeOverlay();
  await setViewport(1280, 800);
});

it('gives every Pen and touch control a 24 px target', async () => {
  await renderApp();
  await pressChord('Ctrl+,');
  await userEvent.click(await screen.findByRole('link', { name: 'Pen and touch' }));
  await screen.findByRole('heading', { level: 1, name: 'Pen and touch' });
  await new Promise((done) => setTimeout(done, 300));
  const main = document.querySelector('main[class*="body"]') as HTMLElement;
  const small: string[] = [];
  for (const el of main.querySelectorAll('input, select, textarea, button, [role="slider"], [role="switch"]')) {
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    if (box.width < 24 || box.height < 24)
      small.push(
        `${el.tagName}[${(el as HTMLInputElement).type ?? ''}] ${Math.round(box.width)}x${Math.round(box.height)}`,
      );
  }
  expect(small).toEqual([]);
});

/** The section list at 640 css px (1280 window, text 200%) and 300: one vertical scroll bar, not two side by side (VA-6, T1-E03-5). */
it.each([900, 640, 300])('shows one scroll bar in the section list at %i css px with text at 200%', async (width) => {
  await setViewport(width, 500);
  document.documentElement.style.fontSize = '200%';
  await renderApp();
  await pressChord('Ctrl+,');
  await screen.findByRole('link', { name: 'General' });
  await new Promise((done) => setTimeout(done, 300));
  const page = document.querySelector('[class*="page"][data-stacked]') ?? document.body;
  const bars: string[] = [];
  for (const el of page.querySelectorAll<HTMLElement>('*')) {
    if (!/auto|scroll/.test(getComputedStyle(el).overflowY)) continue;
    if (el.scrollHeight > el.clientHeight + 1)
      bars.push(`${el.tagName}.${el.className} ${el.scrollHeight}>${el.clientHeight}`);
  }
  expect({ stacked: !!document.querySelector('[data-stacked]'), bars }).toEqual({
    stacked: expect.any(Boolean),
    bars: bars.slice(0, 1),
  });
  document.documentElement.style.fontSize = '';
});
