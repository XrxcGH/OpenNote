// Keys pressed in a table before its spreadsheet keys have loaded, which can take seconds on a slow computer. A key
// that changed nothing is handed to the keys once they arrive (attach.ts). A light module: register.ts uses it at
// start-up.
import type { Editor } from '@tiptap/core';

/** Starts to hold keys. Call the result once the keys are in: it stops, and gives the ones still to run. */
export function holdKeys(editor: Editor): () => KeyboardEvent[] {
  const { dom } = editor.view;
  const pressed: { event: KeyboardEvent; state: Editor['state'] }[] = [];
  const note = (event: KeyboardEvent) => void pressed.push({ event, state: editor.state });
  dom.addEventListener('keydown', note, true);
  return () => {
    dom.removeEventListener('keydown', note, true);
    if (editor.isDestroyed) return [];
    const { doc, selection } = editor.state;
    // Only a key that did nothing, with the same cells still selected.
    return pressed.filter((one) => one.state.doc.eq(doc) && one.state.selection.eq(selection)).map((one) => one.event);
  };
}
