// Tree rows keep their text clear of the row's buttons (walk 12, VB-1, VB-8).
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pressChord, renderApp } from '../../test';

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
});
