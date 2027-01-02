// Password-protected sections (A1-39, A2-16, A4-47). The dialogs send what the person typed and say plainly when
// it's wrong. A locked section's pane offers the way in. Sections lock again after the chosen time and when the
// person leaves them. Their pages stay out of recent pages, and the settings are kept.
// checks-disable-file modifiability: one describe block per feature
import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { emitFakeShellEvent, resetFakeShell, setFakeShell } from '../../platform/shellqol';
import type { NodeId, NodeSummary } from '../../services/notes';
import { sessionStore } from '../../state/session';
import { pressChord, renderApp, typeInto } from '../../test';
import { treeStore } from '../tree';
import {
  isProtectedPage,
  LockedSectionPane,
  loadPrefs,
  lockIfIdle,
  lockLeft,
  protectSection,
  SealedVersionsNotice,
  startSectionLocks,
  unlockSection,
  unlockedSections,
  unprotectSection,
  switchVersion,
} from './sections';

const SECTION = '01m3sa12426sg32pmtyffjaqs1' as NodeId;
const PAGE = '01m3sa12426sg32pmtyffjaqp1' as NodeId;

function node(over: Partial<NodeSummary>): NodeSummary {
  return {
    id: SECTION,
    kind: 'section',
    parentId: null,
    title: 'Diary',
    color: null,
    pageLevel: 0,
    childCount: 1,
    created: '2026-10-01T00:00:00.000Z',
    modified: '2026-10-01T00:00:00.000Z',
    readOnly: false,
    ...over,
  };
}

function seed(protection: 'locked' | 'unlocked') {
  const section = node({ protected: protection });
  const page = node({ id: PAGE, kind: 'page', parentId: SECTION, title: 'Plans', protected: protection });
  treeStore.set((state) => ({ ...state, nodes: { ...state.nodes, [SECTION]: section, [PAGE]: page } }));
  return section;
}

type Call = [string, Record<string, unknown>];

const ok = (name: string) => (name.startsWith('protect.') || name === 'prefs.set' ? { ok: true } : null);

function shell(answer: (name: string, args: Record<string, unknown>) => unknown = ok) {
  const calls: Call[] = [];
  setFakeShell((name, args) => {
    calls.push([name, args]);
    return answer(name, args);
  });
  return calls;
}

/** The toasts' region. While a dialog is open, the hidden announcer says a toast's words too. */
const notifications = () => within(screen.getByRole('status', { name: 'Notifications' }));

afterEach(async () => {
  for (let i = 0; i < 3 && document.querySelector('[role="dialog"]'); i += 1) await pressChord('Escape');
  resetFakeShell();
});

describe('protected sections', () => {
  it('protects a section only with the same password typed twice, at least 8 characters', async () => {
    await renderApp();
    const calls = shell();
    const done = protectSection(node({}));
    const dialog = await screen.findByRole('dialog', { name: 'Protect “Diary” with a password?' });
    expect(within(dialog).getByText(/nobody can open the section/)).toBeTruthy();
    const [first, second] = within(dialog).getAllByLabelText(/password/i);
    await typeInto(first, 'short');
    await typeInto(second, 'short');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Protect' }));
    expect(await within(dialog).findByText('Use at least 8 characters.')).toBeTruthy();
    await userEvent.clear(first);
    await typeInto(first, '12345678');
    expect(within(dialog).getByText(/easy to guess/)).toBeTruthy();
    await userEvent.clear(first);
    await typeInto(first, 'correct horse');
    expect(within(dialog).queryByText(/easy to guess/)).toBeNull();
    await userEvent.clear(second);
    await typeInto(second, 'correct house');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Protect' }));
    expect(await within(dialog).findByText('The passwords are different.')).toBeTruthy();
    expect(calls.some(([name]) => name === 'protect.protect')).toBe(false);
    await userEvent.clear(second);
    await typeInto(second, 'correct horse');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Protect' }));
    expect(await done).toBe(true);
    expect(calls.find(([name]) => name === 'protect.protect')?.[1]).toEqual({ id: SECTION, password: 'correct horse' });
  });

  it('says what protecting deletes, and not that a section is protected while a readable file is left', async () => {
    await renderApp();
    shell((name) => (name === 'protect.protect' ? { ok: true, left: 2 } : ok(name)));
    const done = protectSection(node({}));
    const dialog = await screen.findByRole('dialog', { name: 'Protect “Diary” with a password?' });
    expect(within(dialog).getByText(/page history with every named and kept version/)).toBeTruthy();
    const [first, second] = within(dialog).getAllByLabelText(/password/i);
    await typeInto(first, 'correct horse');
    await typeInto(second, 'correct horse');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Protect' }));
    expect(await done).toBe(true);
    expect(await notifications().findByText(/“Diary” still has 2 readable files or folders/)).toBeTruthy();
    expect(screen.queryByText('“Diary” is protected.')).toBeNull();
  });

  it('says at the next unlock which notebook had a problem when the sections locked', async () => {
    await renderApp();
    startSectionLocks();
    const section = seed('locked');
    shell();
    emitFakeShellEvent({ kind: 'sectionsLocked', reason: 'slept', unsaved: ['Biology'] });
    const done = unlockSection(section);
    const dialog = await screen.findByRole('dialog', { name: 'Unlock “Diary”' });
    await typeInto(within(dialog).getByLabelText('Password'), 'correct horse');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Unlock' }));
    expect(await done).toBe(true);
    expect(await notifications().findByText(/a problem saving “Biology”/)).toBeTruthy();
  });

  it('says that Trash holds copies of a newly protected section, and deletes them only when asked', async () => {
    await renderApp();
    const calls = shell((name) => (name === 'protect.trashCopies' ? { items: ['item-1'] } : ok(name)));
    const done = protectSection(node({}));
    const dialog = await screen.findByRole('dialog', { name: 'Protect “Diary” with a password?' });
    const [first, second] = within(dialog).getAllByLabelText(/password/i);
    await typeInto(first, 'correct horse');
    await typeInto(second, 'correct horse');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Protect' }));
    const copies = await screen.findByRole('dialog', { name: 'Readable copies of “Diary” are in Trash' });
    expect(within(copies).getByText(/1 item in Trash holds/)).toBeTruthy();
    expect(calls.some(([name]) => name === 'protect.purgeTrashCopies')).toBe(false);
    await userEvent.click(within(copies).getByRole('button', { name: 'Delete them for good' }));
    expect(await done).toBe(true);
    expect(calls.find(([name]) => name === 'protect.purgeTrashCopies')?.[1]).toEqual({
      id: SECTION,
      items: ['item-1'],
    });
  });

  it('says when the password is wrong, offers Windows Hello when it is set up, and unlocks', async () => {
    await renderApp();
    const section = seed('locked');
    let tries = 0;
    const calls = shell((name) => {
      if (name === 'protect.status') return { protection: 'locked', hello: true, helloAvailable: true };
      if (name === 'protect.unlock' && tries++ === 0)
        throw Object.assign(new Error('wrong'), { code: 'wrongPassword' });
      return ok(name);
    });
    render(<LockedSectionPane section={section} />);
    expect(screen.getByText('This section is locked.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Unlock section…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unlock “Diary”' });
    expect(within(dialog).getByRole('button', { name: 'Use Windows Hello' })).toBeTruthy();
    await typeInto(within(dialog).getByLabelText('Password'), 'battery staple');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Unlock' }));
    expect(await within(dialog).findByText("The password isn't right.")).toBeTruthy();
    expect((within(dialog).getByLabelText('Password') as HTMLInputElement).value).toBe('');
    await typeInto(within(dialog).getByLabelText('Password'), 'correct horse');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Unlock' }));
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();
    const unlocks = calls.filter(([name]) => name === 'protect.unlock').map(([, args]) => args);
    expect(unlocks).toEqual([
      { id: SECTION, password: 'battery staple' },
      { id: SECTION, password: 'correct horse' },
    ]);
  });

  it('unlocks with Windows Hello without a password', async () => {
    await renderApp();
    const section = seed('locked');
    const calls = shell((name) =>
      name === 'protect.status' ? { protection: 'locked', hello: true, helloAvailable: true } : ok(name),
    );
    const done = unlockSection(section);
    const dialog = await screen.findByRole('dialog', { name: 'Unlock “Diary”' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use Windows Hello' }));
    expect(await done).toBe(true);
    expect(calls.find(([name]) => name === 'protect.unlock')?.[1]).toEqual({ id: SECTION, hello: true });
  });
});

describe('a damaged protected section', () => {
  it('says that it is damaged and that nothing was deleted, instead of asking for the password again', async () => {
    await renderApp();
    const section = seed('locked');
    shell((name) => {
      if (name === 'protect.unlock') throw Object.assign(new Error('damaged'), { code: 'damaged' });
      return ok(name);
    });
    const done = unlockSection(section);
    const dialog = await screen.findByRole('dialog', { name: 'Unlock “Diary”' });
    await typeInto(within(dialog).getByLabelText('Password'), 'correct horse');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Unlock' }));
    expect(await within(dialog).findByText(/“Diary” is damaged.*Nothing was deleted/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await done).toBe(false);
  });
});

describe('a protected section changed on two devices', () => {
  it('says so, switches to the other version, and removes it only after asking', async () => {
    await renderApp();
    const section = seed('locked');
    let kept = ['.sealed-conflict-1a2b3c4d'];
    const calls = shell((name, args) => {
      if (name === 'protect.conflicts') return { versions: kept };
      if (name === 'protect.switchVersion') kept = ['.sealed-conflict-99aa'];
      if (name === 'protect.removeVersion' && args.name === kept[0]) kept = [];
      return ok(name);
    });
    render(<SealedVersionsNotice section={section} />);
    expect(await screen.findByText('This protected section was changed on two devices.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unlock section…' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Switch to the other version' }));
    await expect
      .poll(() => calls.filter(([name]) => name === 'protect.switchVersion').map(([, args]) => args))
      .toEqual([{ id: SECTION, name: '.sealed-conflict-1a2b3c4d' }]);

    await userEvent.click(screen.getByRole('button', { name: 'Remove the other version' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove the other version of “Diary”?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(calls.some(([name]) => name === 'protect.removeVersion')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Remove the other version' }));
    const again = await screen.findByRole('dialog', { name: 'Remove the other version of “Diary”?' });
    await userEvent.click(within(again).getByRole('button', { name: 'Remove the other version' }));
    await expect.poll(() => screen.queryByText('This protected section was changed on two devices.')).toBeNull();
    expect(calls.filter(([name]) => name === 'protect.removeVersion').map(([, args]) => args)).toEqual([
      { id: SECTION, name: '.sealed-conflict-99aa' },
    ]);
  });

  it('says why it does not switch to a version with a key of its own, and where that version is', async () => {
    await renderApp();
    const section = seed('locked');
    shell((name) => {
      if (name === 'protect.switchVersion') throw Object.assign(new Error('other'), { code: 'otherKey' });
      return ok(name);
    });
    expect(await switchVersion(section, '.sealed-conflict-1a2b3c4d')).toBe(false);
    expect(await screen.findByText(/Nothing was deleted: .* in \.sealed-conflict-1a2b3c4d\./)).toBeTruthy();
  });

  it('says why protection stays while the other version needs the password', async () => {
    await renderApp();
    const section = seed('unlocked');
    shell((name) => {
      if (name === 'protect.unprotect') throw Object.assign(new Error('other'), { code: 'otherVersion' });
      return ok(name);
    });
    const done = unprotectSection(section);
    const dialog = await screen.findByRole('dialog', { name: 'Remove protection from “Diary”?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep it, readable' }));
    expect(await done).toBe(false);
    expect(await notifications().findByText(/remove the version you don’t need/)).toBeTruthy();
  });

  it('asks what to do with the page history, and chooses nothing beforehand', async () => {
    await renderApp();
    const section = seed('unlocked');
    const calls = shell();
    const ask = async (button: string) => {
      const done = unprotectSection(section);
      const dialog = await screen.findByRole('dialog', { name: 'Remove protection from “Diary”?' });
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
      await userEvent.click(within(dialog).getByRole('button', { name: button }));
      return done;
    };
    const sent = () => calls.filter(([name]) => name === 'protect.unprotect').map(([, args]) => args.keepHistory);
    expect(await ask('Cancel')).toBe(false);
    expect(sent()).toEqual([]);
    expect(await ask('Delete the history')).toBe(true);
    expect(await ask('Keep it, readable')).toBe(true);
    expect(sent()).toEqual([false, true]);
  });

  it('names the pages that are not encrypted yet', async () => {
    await renderApp();
    const section = seed('unlocked');
    const calls = shell((name) =>
      name === 'protect.conflicts' ? { versions: [], readable: ['Plans', 'Ideas'] } : ok(name),
    );
    render(<SealedVersionsNotice section={section} />);
    expect(await screen.findByText('Not encrypted yet: Plans, Ideas')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Lock section/ }));
    await expect.poll(() => calls.some(([name]) => name === 'protect.lock')).toBe(true);
  });

  it('names them beside another version that sync kept', async () => {
    await renderApp();
    const section = seed('unlocked');
    shell((name) =>
      name === 'protect.conflicts' ? { versions: ['.sealed-conflict-aa11'], readable: ['Plans'] } : ok(name),
    );
    render(<SealedVersionsNotice section={section} />);
    expect(await screen.findByText('Not encrypted yet: Plans')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove the other version' })).toBeTruthy();
  });

  it('shows nothing when sync kept no other version', async () => {
    await renderApp();
    const section = seed('unlocked');
    const calls = shell((name) => (name === 'protect.conflicts' ? { versions: [] } : ok(name)));
    const { container } = render(<SealedVersionsNotice section={section} />);
    await expect.poll(() => calls.some(([name]) => name === 'protect.conflicts')).toBe(true);
    expect(container.textContent).toBe('');
  });
});

describe('protected sections lock again', () => {
  it('locks again after the chosen time without use, and when the person leaves the section', async () => {
    await renderApp();
    seed('unlocked');
    const calls = shell((name) =>
      name === 'prefs.get' ? { protectIdleMinutes: 5, protectLockOnLeave: true } : ok(name),
    );
    expect(await loadPrefs()).toEqual({ idle: 5, leave: true });
    expect(unlockedSections().map((s) => s.id)).toEqual([SECTION]);
    expect(await lockIfIdle(Date.now() + 60_000)).toEqual([]);
    expect((await lockIfIdle(Date.now() + 6 * 60_000)).map((s) => s.id)).toEqual([SECTION]);
    expect(calls.filter(([name]) => name === 'protect.lock')).toEqual([['protect.lock', { id: SECTION }]]);

    seed('unlocked');
    expect(await lockLeft(SECTION, SECTION)).toBe(false);
    expect(await lockLeft(SECTION, null)).toBe(true);
    shell((name) => (name === 'prefs.get' ? { protectIdleMinutes: 0, protectLockOnLeave: false } : ok(name)));
    await loadPrefs();
    seed('unlocked');
    expect(await lockLeft(SECTION, null)).toBe(false);
    expect(await lockIfIdle(Date.now() + 99 * 60_000)).toEqual([]);
  });

  it('counts use in every window, and locks from the main window only', async () => {
    await renderApp();
    seed('unlocked');
    const calls = shell((name) =>
      name === 'prefs.get' ? { protectIdleMinutes: 5, protectLockOnLeave: true } : ok(name),
    );
    await loadPrefs();
    // A pop-out page window in use tells the main window, which then keeps the section open.
    const popOut = new BroadcastChannel('opennote.protect.activity');
    const heard = new BroadcastChannel('opennote.protect.activity');
    const delivered = new Promise((resolve) => heard.addEventListener('message', resolve, { once: true }));
    const later = Date.now() + 60 * 60_000;
    popOut.postMessage({ at: later });
    await delivered;
    popOut.close();
    heard.close();
    expect(await lockIfIdle(later + 60_000)).toEqual([]);
    // A pop-out never locks on its own clock.
    const scope = window as { __OPENNOTE_WINDOW__?: { kind: string } };
    scope.__OPENNOTE_WINDOW__ = { kind: 'page' };
    try {
      expect(await lockIfIdle(later + 99 * 60_000)).toEqual([]);
    } finally {
      delete scope.__OPENNOTE_WINDOW__;
    }
    expect(calls.filter(([name]) => name === 'protect.lock')).toEqual([]);
    expect((await lockIfIdle(later + 6 * 60_000)).map((s) => s.id)).toEqual([SECTION]);
  });

  it('keeps protected pages out of recent pages', async () => {
    await renderApp();
    startSectionLocks();
    seed('unlocked');
    expect(isProtectedPage(PAGE)).toBe(true);
    sessionStore.set((state) => ({ ...state, recentPages: [PAGE] }));
    await expect.poll(() => sessionStore.get().recentPages.includes(PAGE)).toBe(false);
  });

  it("takes a protected page's flashcards and Upcoming items out of browser storage", async () => {
    const { inlineCards, syncInlineDeck, deckById, pageDeckId } = await import('../study');
    const { setPageItems } = await import('../tools');
    const blocks = [
      { id: 'b1', markdown: 'Secret word :: hidden answer' },
      { id: 'b2', markdown: '- [ ] Pay rent 2026-10-20' },
    ];
    await syncInlineDeck(PAGE, 'Plans', inlineCards(blocks));
    setPageItems({ id: PAGE, title: 'Plans' }, blocks, { now: Date.parse('2026-10-15'), timeZone: 'UTC' });
    expect(deckById(pageDeckId(PAGE))).toBeDefined();
    const kept = () => Object.keys(localStorage).map((key) => localStorage.getItem(key) ?? '');
    expect(kept().some((value) => value.includes('Pay rent'))).toBe(true);
    await renderApp();
    startSectionLocks();
    seed('unlocked');
    sessionStore.set((state) => ({ ...state, recentPages: [] }));
    await expect.poll(() => deckById(pageDeckId(PAGE))).toBeUndefined();
    await expect
      .poll(() => kept().some((value) => value.includes('hidden answer') || value.includes('Pay rent')))
      .toBe(false);
  });

  it('keeps the lock settings', async () => {
    const calls = shell((name) => (name === 'prefs.get' ? {} : ok(name)));
    await renderApp();
    const { navigate } = await import('../../app/location');
    navigate({ view: 'settings', section: 'storage' });
    await screen.findByRole('heading', { name: 'Protected sections' });
    await userEvent.selectOptions(screen.getByLabelText('Lock after'), '30');
    await userEvent.click(screen.getByRole('switch', { name: 'Lock a protected section when I leave it' }));
    const patches = calls.filter(([name]) => name === 'prefs.set').map(([, args]) => args.patch);
    expect(patches).toEqual([{ protectIdleMinutes: 30 }, { protectLockOnLeave: false }]);
  });
});
