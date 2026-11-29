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
      small.push(`${el.tagName}[${(el as HTMLInputElement).type ?? ''}] ${Math.round(box.width)}x${Math.round(box.height)}`);
  }
  expect(small).toEqual([]);
});
