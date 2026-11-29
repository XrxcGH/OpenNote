import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { disarmChange, recordChange } from '../../search';
import { renderUi } from '../../../test';
import { UndoButton } from './UndoRedoButtons';

afterEach(() => disarmChange());

describe('the title bar Undo after a change across pages (T2-E04-6)', () => {
  it('puts back every page of a replace in one step', async () => {
    const undo = vi.fn(async () => 99);
    renderUi(<UndoButton presentation="full" />);
    const button = screen.getByRole('button', { name: 'Undo' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    recordChange({ label: 'Replaced 400 matches on 100 pages.', undo }, 'Replaced 400 matches on 100 pages.');
    await waitFor(() => expect(button.getAttribute('aria-disabled')).not.toBe('true'));
    await userEvent.click(button);
    await waitFor(() => expect(undo).toHaveBeenCalledTimes(1));
  });
});
