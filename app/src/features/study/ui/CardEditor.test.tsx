// Editing a card keeps what the editor has no field for.
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderUi } from '../../../test';
import { CardEditor } from './CardEditor';

describe('editing an imported card', () => {
  it('keeps its pictures', async () => {
    const images = { front: ['data:image/png;base64,AA=='], back: [] };
    const onSave = vi.fn();
    renderUi(
      <CardEditor
        card={{ id: 'a', kind: 'basic', front: 'Cell', back: 'Unit of life', images, origin: 'import' }}
        onSave={onSave}
        onCancel={() => undefined}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ images }));
  });
});
