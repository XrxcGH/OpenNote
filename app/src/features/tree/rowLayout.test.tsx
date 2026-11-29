// Tree rows keep their text clear of the row's buttons (walk 12, VB-1, VB-8).
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pressChord, renderApp, setViewport } from '../../test';

describe('tree row layout', () => {
  it('ends the title before the More actions button when the row is hovered', async () => {
    await renderApp();
    const tree = await screen.findByRole('tree', { name: 'Notebooks' });
    const row = await within(tree).findByRole('treeitem', { name: 'Biology 101' });
    await userEvent.hover(row);
    const more = within(row).getByRole('button', { name: 'More actions for Biology 101' });
    const title = row.querySelector('[id$="-title"]') as HTMLElement;
    await expect.poll(() => getComputedStyle(more).opacity).toBe('1');
    expect(title.getBoundingClientRect().right).toBeLessThanOrEqual(more.getBoundingClientRect().left + 0.5);
  });

  it('shows the whole default name of a new section group in its rename field (VB-8)', async () => {
    await renderApp();
    const tree = await screen.findByRole('tree', { name: 'Notebooks' });
    const row = await within(tree).findByRole('treeitem', { name: 'Labs' });
    row.focus();
    await pressChord('F2');
    const field = (await screen.findByRole('textbox', { name: 'Rename Labs' })) as HTMLInputElement;
    await userEvent.fill(field, 'New section group');
    await new Promise((done) => setTimeout(done, 100));
    expect(field.scrollWidth).toBeLessThanOrEqual(field.clientWidth);
  });

  it.each(['pointer', 'touch'] as const)(
    'does not cut rows or crowd their buttons at 300 css px with text at 200% in %s density (VB-4)',
    async (density) => {
      await setViewport(300, 900);
      document.documentElement.style.fontSize = '200%';
      try {
        await renderApp({ density });
        document.documentElement.dataset.density = density === 'touch' ? 'touch' : '';
        if (density === 'pointer') document.documentElement.removeAttribute('data-density');
        const tree = await screen.findByRole('tree', { name: 'Notebooks' });
        const row = await within(tree).findByRole('treeitem', { name: 'Biology 101' });
        await userEvent.hover(row);
        await new Promise((done) => setTimeout(done, 300));
        const box = row.getBoundingClientRect();
        const report: string[] = [];
        for (const child of row.querySelectorAll<HTMLElement>('.' + CSS.escape(row.className.split(' ')[0]) + ' *')) {
          const b = child.getBoundingClientRect();
          if (b.height > 0 && (b.top < box.top - 0.5 || b.bottom > box.bottom + 0.5))
            report.push(
              `${child.tagName}.${child.className} ${Math.round(b.top - box.top)}..${Math.round(b.bottom - box.top)} of ${Math.round(box.height)}`,
            );
        }
        expect(report).toEqual([]);
        const twisty = row.querySelector<HTMLElement>('[data-twisty]');
        const more = within(row).getByRole('button', { name: /More actions/ });
        if (twisty)
          expect(more.getBoundingClientRect().left - twisty.getBoundingClientRect().right).toBeGreaterThanOrEqual(8);
      } finally {
        document.documentElement.style.fontSize = '';
        document.documentElement.removeAttribute('data-density');
        await setViewport(1280, 800);
      }
    },
  );
});
