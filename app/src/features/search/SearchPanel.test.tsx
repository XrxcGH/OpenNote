import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { getLocation } from '../../app/location';
import { closeOverlay } from '../../shell/commandbar/overlays';
import { qolStore } from '../../state/qol';
import { announcements, expectNoAxeViolations, pressChord, renderApp, setViewport } from '../../test';

afterEach(async () => {
  closeOverlay();
  document.documentElement.style.fontSize = '';
  await setViewport(1280, 800);
});

async function openPanel() {
  await pressChord('Ctrl+Shift+F');
  return screen.findByRole('combobox', { name: 'Search notes' });
}

describe('the search panel in a small window', () => {
  it.each([
    ['touch', 1],
    ['mouse', 2],
  ] as const)(
    'keeps its results inside the window in %s density with text at %i x (W9-VA-9)',
    async (density, scale) => {
      await setViewport(900, 700);
      document.documentElement.style.fontSize = `${scale * 100}%`;
      await renderApp({ density });
      await openPanel();
      await userEvent.keyboard('*');
      const list = await screen.findByRole('listbox', { name: 'Results' });
      await expect.poll(() => list.querySelectorAll('[role="option"]').length).toBeGreaterThan(3);
      const dialog = screen.getByRole('dialog', { name: 'Search' });
      expect(dialog.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight + 1);
      const rows = list.querySelectorAll('[role="option"]');
      expect(rows[1].getBoundingClientRect().top - rows[0].getBoundingClientRect().bottom).toBeGreaterThanOrEqual(3);
    },
  );
});

describe('the search panel', () => {
  it('offers archived pages and the transcript and image description scopes', async () => {
    await renderApp();
    await openPanel();
    const filters = screen.getByRole('group', { name: 'Filters' });
    const archived = within(filters).getByRole('switch', { name: 'Include archived' });
    expect(archived.getAttribute('aria-checked')).toBe('false');
    await userEvent.click(archived);
    await waitFor(() => expect(archived.getAttribute('aria-checked')).toBe('true'));
    const scope = within(filters).getByRole('combobox', { name: 'Look in' });
    for (const name of ['Recording transcripts', 'Descriptions and text in images']) {
      expect(within(scope).getByRole('option', { name })).toBeTruthy();
    }
  });

  it('opens with Ctrl+Shift+F as a combobox with a listbox of results, and closes again', async () => {
    await renderApp();
    const box = await openPanel();
    expect(screen.getByRole('dialog', { name: 'Search' })).toBeTruthy();
    expect(document.activeElement).toBe(box);
    const list = await screen.findByRole('listbox', { name: 'Results' });
    expect(box.getAttribute('aria-controls')).toBe(list.id);
    await expectNoAxeViolations(document.body);
    await pressChord('Ctrl+Shift+F');
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Search notes' })).toBeNull());
  });

  it('finds a page by its title, announces the count, bolds the match, and opens the page on Enter', async () => {
    await renderApp();
    const box = await openPanel();
    await userEvent.keyboard('mitosis');
    const option = await screen.findByRole('option', { name: /Mitosis/ });
    await waitFor(() => expect(box.getAttribute('aria-activedescendant')).toBe(option.id));
    // A match is bold as well as colored.
    expect(within(option).getAllByText(/mitosis/i)[0].tagName).toBe('STRONG');
    await waitFor(() => expect(announcements().at(-1)).toBe('1 result'), { timeout: 3000 });
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Search notes' })).toBeNull());
    const here = getLocation();
    expect(here.view === 'workspace' && here.pageId !== null).toBe(true);
    expect(await screen.findByRole('heading', { level: 1, name: 'Mitosis' })).toBeTruthy();
  });

  it('closes the Home page when a result opens, even for the page already selected (T2-D04-1)', async () => {
    await renderApp();
    // The second round opens the page that is already selected, which fires no navigation.
    for (const round of [1, 2]) {
      qolStore.set((state) => ({ ...state, homeOpen: true }));
      await openPanel();
      await userEvent.keyboard('mitosis');
      await screen.findByRole('option', { name: /Mitosis/ });
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(qolStore.get().homeOpen, `round ${round}`).toBe(false));
    }
    qolStore.set((state) => ({ ...state, homeOpen: false }));
  });

  it('says when nothing matches, and shows the filters as named controls', async () => {
    await renderApp();
    await openPanel();
    await userEvent.keyboard('zzqxyw');
    const none = await screen.findByText('No pages match.');
    // The drawing sits with the words, as in the other empty lists.
    expect(none.parentElement?.querySelector('svg')).toBeTruthy();
    const filters = screen.getByRole('group', { name: 'Filters' });
    for (const name of ['Regular expression', 'Titles only']) {
      expect(within(filters).getByRole('switch', { name })).toBeTruthy();
    }
    for (const name of ['Tag', 'Changed', 'Look in']) {
      expect(within(filters).getByRole('combobox', { name })).toBeTruthy();
    }
  });
});

describe('the search results list (T2-E04-4, VA-2)', () => {
  it('lays rows out one after another and keeps the list inside the window', async () => {
    await setViewport(1280, 800);
    await renderApp({ fixture: 'large' });
    await openPanel();
    await userEvent.keyboard('*');
    const list = await screen.findByRole('listbox', { name: 'Results' });
    await expect.poll(() => list.querySelectorAll('[role="option"]').length).toBeGreaterThan(20);
    const rows = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
    // Real results carry a wrapped snippet. The memory index has none, so each title is made long to wrap.
    for (const row of rows) row.firstElementChild!.textContent = 'plover '.repeat(60);
    for (const row of rows) expect(row.scrollHeight).toBeLessThanOrEqual(row.clientHeight + 1);
    for (let at = 1; at < rows.length; at += 1) {
      expect(rows[at].getBoundingClientRect().top).toBeGreaterThanOrEqual(rows[at - 1].getBoundingClientRect().bottom);
    }
    const dialog = screen.getByRole('dialog', { name: 'Search' });
    expect(list.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(list.getBoundingClientRect().bottom).toBeLessThanOrEqual(dialog.getBoundingClientRect().bottom + 1);
  });
});

describe('a cut result list (T2-E04-5)', () => {
  it('says the list is cut and loads more on request', async () => {
    await renderApp({ fixture: 'large' });
    await openPanel();
    await userEvent.keyboard('*');
    const list = await screen.findByRole('listbox', { name: 'Results' });
    await expect.poll(() => list.querySelectorAll('[role="option"]').length).toBe(50);
    expect(await screen.findByText('Showing the first 50 results. More pages may match.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Show more results' }));
    await expect.poll(() => list.querySelectorAll('[role="option"]').length).toBe(100);
  });
});
