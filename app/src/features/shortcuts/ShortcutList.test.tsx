import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { chord, defineCommand } from '../../commands/registry';
import { commands, shortcutListSections } from '../../registries';
import { closeOverlay } from '../../shell/commandbar/overlays';
import { getLocation } from '../../app/location';
import { setShortcut } from '../../state/keymap';
import { updateSettings } from '../../state/settings';
import { announcements, expectNoAxeViolations, pressChord, renderApp, setViewport, typeInto } from '../../test';

const stops: (() => void)[] = [];

afterEach(() => {
  closeOverlay();
  stops.splice(0).forEach((stop) => stop());
});

async function openList(keys = 'Ctrl+/') {
  await pressChord(keys);
  return screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
}

function rowOf(dialog: HTMLElement, name: string) {
  return within(dialog)
    .getByRole('rowheader', { name: new RegExp(`^${name}`) })
    .closest('tr') as HTMLElement;
}

describe('the shortcut list', () => {
  it('opens with Ctrl+/ as a dialog of real tables with every command and its keys', async () => {
    await renderApp();
    const dialog = await openList();
    const tables = within(dialog).getAllByRole('table');
    expect(tables.length).toBeGreaterThan(2);
    const row = rowOf(dialog, 'Toggle dark mode');
    expect(within(row).getByText('Ctrl+Shift+D')).toBeTruthy();
    expect(within(rowOf(dialog, 'Go to a page')).getByText('Ctrl+O')).toBeTruthy();
    expect(within(dialog).getByRole('heading', { name: 'Keys that always work' })).toBeTruthy();
    expect(rowOf(dialog, 'Move between the parts of the window').textContent).toContain('Shift+F6');
    await expectNoAxeViolations(document.body);
  });

  it('keeps "None" on one line in a 400 px window', async () => {
    await setViewport(400, 700);
    try {
      await renderApp({ sizeClass: 'compact' });
      const dialog = await openList();
      const none = within(dialog).getAllByText('None')[0];
      expect(none.getClientRects()).toHaveLength(1);
    } finally {
      await setViewport(1280, 800);
    }
  });

  it('filters by name or by key, and says when nothing matches', async () => {
    await renderApp();
    const dialog = await openList();
    const filter = within(dialog).getByRole('textbox', { name: 'Filter shortcuts' });
    const all = within(dialog).getAllByRole('row').length;
    await typeInto(filter, 'ctrl+k');
    await waitFor(() => expect(within(dialog).getAllByRole('row').length).toBeLessThan(all / 2));
    expect(rowOf(dialog, 'Open command palette')).toBeTruthy();
    await userEvent.clear(filter);
    await typeInto(filter, 'zzqx');
    expect(await within(dialog).findByText('No shortcuts match "zzqx".')).toBeTruthy();
  });

  it('closes on Ctrl+/ again and on Escape, and gives focus back', async () => {
    await renderApp();
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    await openList();
    await pressChord('Ctrl+/');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
    await openList();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    opener.remove();
  });
});

describe('the shortcut list sets and changes', () => {
  it('resets one command and all of them', async () => {
    await renderApp();
    await setShortcut('theme.toggle', [chord('Ctrl+Alt+K')]);
    await setShortcut('app.quickSwitcher', [chord('Ctrl+Alt+J')]);
    const dialog = await openList();
    const row = rowOf(dialog, 'Toggle dark mode');
    expect(within(row).getByText('Ctrl+Alt+K')).toBeTruthy();
    await userEvent.click(within(row).getByRole('button', { name: 'Reset Toggle dark mode' }));
    await waitFor(() => expect(within(rowOf(dialog, 'Toggle dark mode')).getByText('Ctrl+Shift+D')).toBeTruthy());
    expect(announcements().at(-1)).toBe('Reset Toggle dark mode to its usual shortcut.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reset all shortcuts' }));
    await waitFor(() => expect(within(rowOf(dialog, 'Go to a page')).getByText('Ctrl+O')).toBeTruthy());
    expect(within(dialog).queryByRole('button', { name: 'Reset all shortcuts' })).toBeNull();
  });

  it('shows the OneNote set, and where a command moved to', async () => {
    stops.push(
      commands.register(
        defineCommand({
          id: 'test.align',
          title: 'commands.colors.ink',
          category: 'editing',
          keys: [chord('Ctrl+E')],
          presetKeys: { onenote: [chord('Ctrl+Alt+E')] },
          run() {},
        }),
      ),
    );
    await renderApp({ settings: { keymap: { preset: 'onenote' } } });
    const dialog = await openList('F1');
    expect(within(rowOf(dialog, 'Go to a page')).getByText('Ctrl+E')).toBeTruthy();
    const moved = rowOf(dialog, 'Ink');
    expect(within(moved).getByText('Ctrl+Alt+E')).toBeTruthy();
    expect(moved.textContent).toContain('Moved from Ctrl+E, which Go to a page uses in the OneNote set.');
  });

  it('lists the tables that later phases add, after the fixed keys', async () => {
    stops.push(
      shortcutListSections.register({
        id: 'test.gestures',
        title: 'commands.bar.more',
        order: 1,
        Component: () => <p>{'Two fingers scroll.'}</p>,
      }),
    );
    await renderApp();
    const dialog = await openList();
    expect(within(dialog).getByRole('heading', { name: 'More' })).toBeTruthy();
    expect(within(dialog).getByText('Two fingers scroll.')).toBeTruthy();
  });
});

describe("the OneNote set's clashes", () => {
  it('moves the shortcut list to F1 and reopening a tab off Ctrl+Shift+T, and says where each went', async () => {
    await renderApp({ settings: { keymap: { preset: 'onenote' } } });
    const dialog = await openList('F1');
    const list = rowOf(dialog, 'Show keyboard shortcuts');
    expect(within(list).getByText('F1')).toBeTruthy();
    expect(list.textContent).toContain('Moved from Ctrl+/, which Numbered list uses in the OneNote set.');
    expect(list.textContent).toContain('In this set it is F1.');
    const reopen = rowOf(dialog, 'Reopen closed tab');
    expect(within(reopen).getByText('Ctrl+Alt+Shift+T')).toBeTruthy();
    expect(reopen.textContent).toContain(
      'Moved from Ctrl+Shift+T, which Select the page title uses in the OneNote set.',
    );
    expect(within(rowOf(dialog, 'Select the page title')).getByText('Ctrl+Shift+T')).toBeTruthy();
    // F1 closes the list again, as Ctrl+/ does in the default set.
    await pressChord('F1');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps Ctrl+/ and Ctrl+Shift+T in the default set, with no moved lines', async () => {
    await renderApp();
    const dialog = await openList();
    const list = rowOf(dialog, 'Show keyboard shortcuts');
    expect(within(list).getByText('Ctrl+/')).toBeTruthy();
    expect(list.textContent).not.toContain('Moved');
    expect(within(rowOf(dialog, 'Reopen closed tab')).getByText('Ctrl+Shift+T')).toBeTruthy();
  });
});

describe('the code editor in the shortcut list', () => {
  it('lists the code command under Code editor with a note on both rows', async () => {
    await renderApp();
    const dialog = await openList();
    const group = within(dialog).getByRole('table', { name: 'Code editor' });
    const accept = within(group)
      .getByRole('rowheader', { name: /^Accept suggestion/ })
      .closest('tr') as HTMLElement;
    expect(within(accept).getByText('Ctrl+Tab')).toBeTruthy();
    expect(accept.textContent).toContain('Before Go to the next tab while a code editor has focus.');
    expect(rowOf(dialog, 'Go to the next tab').textContent).toContain(
      'In the code editor, Ctrl+Tab runs Accept suggestion. Press Escape, then Tab to leave the editor first.',
    );
    expect(within(rowOf(dialog, 'Go to the next tab')).getByText('Ctrl+Page Down')).toBeTruthy();
  });

  it('drops both notes when the code command moves to another chord', async () => {
    await renderApp();
    const before = await openList();
    expect(rowOf(before, 'Go to the next tab').textContent).toContain('In the code editor');
    expect(within(before).getByRole('table', { name: 'Code editor' }).textContent).toContain(
      'Before Go to the next tab',
    );
    closeOverlay();
    await setShortcut('code.completion.accept', [chord('Alt+Enter')]);
    const dialog = await openList();
    const group = within(dialog).getByRole('table', { name: 'Code editor' });
    const accept = within(group)
      .getByRole('rowheader', { name: /^Accept suggestion/ })
      .closest('tr') as HTMLElement;
    expect(within(accept).getByText('Alt+Enter')).toBeTruthy();
    expect(accept.textContent).not.toContain('Before Go to the next tab');
    expect(rowOf(dialog, 'Go to the next tab').textContent).not.toContain('In the code editor');
  });

  it('adds a Code editor block to the keys that always work', async () => {
    await renderApp();
    const dialog = await openList();
    const fixed = within(dialog).getByRole('table', { name: 'Keys that always work' });
    expect(
      within(fixed).getByRole('rowheader', { name: 'In the code editor: indent or outdent the lines you touch.' }),
    ).toBeTruthy();
    expect(within(fixed).getByRole('rowheader', { name: 'In the code editor: leave the editor.' })).toBeTruthy();
    expect(within(fixed).getByText('Escape, then Tab')).toBeTruthy();
    expect(within(fixed).getByRole('rowheader', { name: 'In the code editor: dismiss a suggestion.' })).toBeTruthy();
    expect(
      within(fixed).getByRole('rowheader', { name: 'In the code editor: move between the fields of a snippet.' }),
    ).toBeTruthy();
  });
});

describe('the gestures in the shortcut list', () => {
  it('lists each pen and touch gesture with whether it is on, and links to Pen and touch settings', async () => {
    await renderApp();
    await updateSettings({ ink: { gestures: { scribbleErase: false } } });
    const dialog = await openList();
    const table = within(dialog).getByRole('table', { name: 'Pen and touch gestures' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((row) => within(row).getByRole('rowheader').textContent)).toEqual([
      'Scribble to erase',
      'Circle and tap to select',
      'Two-finger double tap to undo',
      'Three-finger double tap to redo',
    ]);
    expect(rows[0].textContent).toContain('Off');
    expect(rows[1].textContent).toContain('On');
    await updateSettings({ ink: { gestures: { scribbleErase: true } } });
    await waitFor(() => expect(within(table).getAllByRole('row')[1].textContent).toContain('On'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open Pen and touch settings' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(getLocation()).toEqual({ view: 'settings', section: 'penAndTouch' });
  });
});
