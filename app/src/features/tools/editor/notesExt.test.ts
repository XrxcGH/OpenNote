// @vitest-environment jsdom
// The line answers run inside each transaction, so a calculation that throws must not take the typing with it.
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { describe, expect, it, vi } from 'vitest';
import { notesExtension } from './notesExt';

vi.mock('../calculator', async (original) => ({
  ...(await original<typeof import('../calculator')>()),
  evaluateNotes: () => {
    throw new RangeError('Maximum call stack size exceeded');
  },
}));

describe('a calculation that throws', () => {
  it('keeps what is typed', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const editor = new Editor({ extensions: [Document, Paragraph, Text, notesExtension()], content: '<p></p>' });
    editor.commands.insertContent('x =');
    editor.commands.insertContent(' and more');
    expect(editor.state.doc.textContent).toBe('x = and more');
    expect(logged).toHaveBeenCalled();
    editor.destroy();
    logged.mockRestore();
  });
});
