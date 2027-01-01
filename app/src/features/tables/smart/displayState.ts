// The state of the results drawn over a table, apart from the plugin that draws them (display.ts), so the clipboard,
// the keys, and the pointer read which rows a filter hides without loading the formula engine.
import { PluginKey } from '@tiptap/pm/state';
import type { EditorState } from '@tiptap/pm/state';
import { DecorationSet } from '@tiptap/pm/view';
import type { EditorView } from '@tiptap/pm/view';

export interface DisplayState {
  set: DecorationSet;
  /** Whether the table's editor has focus. Without focus no cell is being edited, so every result shows. */
  focused: boolean;
}

export const displayState = new PluginKey<DisplayState>('opennote.smartDisplayState');

/** The decorations of the editor, or empty ones before the plugin is added. */
export const decorationsOf = (state: EditorState): DecorationSet =>
  displayState.getState(state)?.set ?? DecorationSet.empty;

/** The grid rows a filter hides, as the table shows them now. A change to a range leaves these rows alone. */
export function filteredRows(state: EditorState): Set<number> {
  const hidden = decorationsOf(state).find(undefined, undefined, (spec) => spec.kind === 'hidden');
  return new Set(hidden.map((decoration) => state.doc.resolve(decoration.from).index()));
}

/** The table editors that draw results now (display.ts adds and removes them). */
export const displayViews = new Set<EditorView>();

/**
 * The IDs of the rows a filter hides in any table on screen. For code that gets a table's data and not its editor,
 * such as the structure commands.
 */
export function filteredRowIds(): Set<unknown> {
  const ids = new Set<unknown>();
  for (const view of displayViews)
    for (const row of filteredRows(view.state)) ids.add(view.state.doc.firstChild?.child(row).attrs.rowId);
  return ids;
}
