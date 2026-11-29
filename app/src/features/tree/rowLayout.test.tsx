// Tree rows keep their text clear of the row's buttons (walk 12, VB-1, VB-8).
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderApp } from '../../test';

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
});
