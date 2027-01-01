// Two devices that sync through a folder, in the real app. A device is a profile, and they run one after the other.
// A sets sync up and B joins on the screen. A note and an edit cross. Then a notebook whose folder on A became a
// junction (moved to another drive, say) is not deleted on B.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Key } from 'webdriverio';
import { launchApp, removeFolder, skipReason, tools } from '../harness.ts';
import type { AppSession, Browser } from '../harness.ts';
import { literal, namedButton, paletteOption } from '../locators.ts';

const PASSPHRASE = 'seven quiet herons by the canal';
const FROM_A = 'Written on the first device';
const FROM_B = 'Added on the second device';
const NOTEBOOK = 'Biology 101';
const WAIT = { timeout: 20_000 };

const root = mkdtempSync(join(tmpdir(), 'opennote-e2e-sync-'));
const shared = join(root, 'shared');
const notes = (device: string) => join(root, device, 'Documents', 'OpenNote');

/** A profile whose notes folder is chosen, as after setup. Only A starts with the sample library. */
function profile(device: string): void {
  mkdirSync(notes(device), { recursive: true });
  mkdirSync(join(root, device, 'roaming'), { recursive: true });
  mkdirSync(join(root, device, 'local'), { recursive: true });
  const settings = { schemaVersion: 1, minWriterSchema: 1, storage: { notesFolder: notes(device) } };
  writeFileSync(join(root, device, 'roaming', 'settings.json'), JSON.stringify(settings));
  const state = { stateVersion: 1, setup: { status: 'done' } };
  writeFileSync(join(root, device, 'local', 'state.json'), JSON.stringify(state));
}

/** Every file under `folder` that sync would take, by relative path, with a hash of what it holds. */
function files(folder: string, prefix = ''): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const name = entry.name.toLowerCase();
    if (name.startsWith('~') || name.startsWith('.osync-') || name === 'desktop.ini') continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) Object.assign(found, files(path, `${prefix}${entry.name}/`));
    else if (entry.isFile()) found[prefix + entry.name] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  return found;
}

const onDisk = (folder: string, text: string) =>
  Object.keys(files(folder)).some((path) => readFileSync(join(folder, path), 'utf8').includes(text));

/** One round of sync, asked of the app, with its result. */
async function sync(browser: Browser): Promise<void> {
  const answer = await browser.execute(async () => {
    const tauri = (window as unknown as { __TAURI_INTERNALS__: { invoke(c: string, a: object): Promise<unknown> } })
      .__TAURI_INTERNALS__;
    try {
      await tauri.invoke('sync_call', { name: 'syncNow', args: null });
      return 'done';
    } catch (error) {
      return JSON.stringify(error);
    }
  });
  assert.equal(answer, 'done', 'the sync round finished');
}

const rows = (browser: Browser, tree: string) =>
  browser.execute(
    (tree) =>
      [...document.querySelectorAll(`[role="tree"][aria-label="${tree}"] [role="treeitem"]`)].map(
        (row) => document.getElementById(row.getAttribute('aria-labelledby') ?? '')?.textContent ?? '',
      ),
    tree,
  );

async function clickRow(browser: Browser, tree: string, name: string): Promise<void> {
  await browser.waitUntil(async () => (await rows(browser, tree)).includes(name), {
    ...WAIT,
    timeoutMsg: `no "${name}" in the ${tree} tree`,
  });
  await browser.execute(
    (tree, name) => {
      const all = document.querySelectorAll(`[role="tree"][aria-label="${tree}"] [role="treeitem"]`);
      const row = [...all].find(
        (one) => document.getElementById(one.getAttribute('aria-labelledby') ?? '')?.textContent === name,
      );
      (row as HTMLElement).click();
    },
    tree,
    name,
  );
}

/** Opens Lectures > Mitosis, and answers with its text box once that holds `text`. */
async function openMitosis(browser: Browser, text = '') {
  await browser.waitUntil(async () => (await rows(browser, 'Notebooks')).includes(NOTEBOOK), WAIT);
  if (!(await rows(browser, 'Notebooks')).includes('Lectures')) await clickRow(browser, 'Notebooks', NOTEBOOK);
  await clickRow(browser, 'Notebooks', 'Lectures');
  await clickRow(browser, 'Pages', 'Mitosis');
  const box = browser.$('[role="textbox"][aria-label="Page text"]');
  await box.waitForExist(WAIT);
  await browser.waitUntil(async () => (await box.getText()).includes(text), {
    ...WAIT,
    timeoutMsg: `the page never showed "${text}"`,
  });
  return box;
}

/** Types at the end of the page's text, and waits until it is saved. */
async function write(browser: Browser, device: string, text: string, has = ''): Promise<void> {
  const box = await openMitosis(browser, has);
  await box.click();
  await browser.keys([Key.Ctrl, Key.End]);
  await browser.keys(` ${text}`);
  await browser.waitUntil(async () => onDisk(notes(device), text), { ...WAIT, timeoutMsg: `"${text}" never saved` });
}

let session: AppSession | undefined;

/** Closes the window as its close button does, so the app saves and exits before its files are touched. */
async function quit(): Promise<void> {
  const name = basename(tools().exe ?? 'opennote.exe').replace(/\.exe$/i, '');
  const script =
    `$app = Get-Process -Name '${name}' -ErrorAction SilentlyContinue | Sort-Object StartTime -Descending | ` +
    'Select-Object -First 1; if (-not $app) { exit 2 }; [void]$app.CloseMainWindow(); ' +
    '[void]$app.WaitForExit(20000); exit [int](-not $app.HasExited)';
  execFileSync('powershell.exe', ['-NoProfile', '-Command', script]);
  await session?.close();
  session = undefined;
}

const press = async (browser: Browser, button: string) => {
  const found = browser.$(namedButton('', button));
  await found.waitForClickable(WAIT);
  await found.click();
};

const fill = async (browser: Browser, label: string, value: string) => {
  const input = browser.$(`//label[normalize-space(.)=${literal(label)}]/following-sibling::input`);
  await input.waitForExist(WAIT);
  await input.setValue(value);
};

/** Settings > Sync through its command, then a button there, then the shared folder. */
async function startWizard(browser: Browser, button: string): Promise<void> {
  await browser.action('key').down(Key.Ctrl).down('k').up('k').up(Key.Ctrl).perform();
  const box = browser.$('[role="combobox"]');
  await box.waitForExist(WAIT);
  await box.setValue('Sync settings');
  const option = browser.$(paletteOption('Sync settings'));
  await option.waitForExist(WAIT);
  await option.click();
  await press(browser, button);
  await fill(browser, 'Folder', shared);
  await press(browser, 'Next');
}

const linked = join(notes('a'), NOTEBOOK);
const moved = join(root, 'elsewhere', NOTEBOOK);

// B starts with no notebooks and so no tree, which launchApp would wait for. 'fresh' skips that wait and the
// sample library. The profile already says that setup is done.
const open = async (device: string) => {
  // A step that failed leaves its app running, which would keep the next one from starting.
  await session?.close();
  session = await launchApp({ profileDir: join(root, device), profile: device === 'a' ? 'ready' : 'fresh' });
  await session.browser.$('[role="switch"][aria-label="Dark mode"]').waitForExist(WAIT);
  return session.browser;
};

describe('two devices that sync', { skip: skipReason() }, () => {
  mkdirSync(shared);
  profile('a');
  profile('b');

  after(async () => {
    await session?.close();
    removeFolder(root);
  });

  it('sets sync up on one device and joins it on the other', async () => {
    let browser = await open('a');
    await write(browser, 'a', FROM_A);
    await startWizard(browser, 'Set up sync');
    await fill(browser, 'Passphrase', PASSPHRASE);
    await fill(browser, 'Type the passphrase again', PASSPHRASE);
    await press(browser, 'Next');
    const shown = browser.$('[data-testid="sync-recovery-key"]');
    await shown.waitForExist(WAIT);
    const groups = (await shown.getText()).trim().split('-');
    await press(browser, 'Next');
    const asked = browser.$$('//label[starts-with(normalize-space(.), "Group ")]');
    await browser.waitUntil(async () => (await asked.length) === 2, WAIT);
    for (const label of await asked.map((one) => one.getText())) {
      await fill(browser, label, groups[Number(label.replace(/\D/g, '')) - 1]);
    }
    await press(browser, 'Finish');
    await browser.$(namedButton('', 'Sync now')).waitForExist(WAIT);
    await sync(browser);
    // The app starts again where it was left, so leave Settings first.
    await press(browser, 'Back to notes');
    await quit();

    browser = await open('b');
    await startWizard(browser, 'Join a sync from another device');
    await browser.$('//button[@role="radio"][contains(., "With the passphrase")]').click();
    await fill(browser, 'Passphrase', PASSPHRASE);
    await press(browser, 'Finish');
    await browser.$(namedButton('', 'Sync now')).waitForExist(WAIT);
    await sync(browser);
    await press(browser, 'Back to notes');
    await quit();
  });

  it('carries a note to the other device and an edit back', async () => {
    let browser = await open('b');
    await sync(browser);
    assert.ok(onDisk(notes('b'), FROM_A), 'B has the note from A on disk');
    await write(browser, 'b', FROM_B, FROM_A);
    await sync(browser);
    await quit();

    browser = await open('a');
    await sync(browser);
    assert.ok(onDisk(notes('a'), FROM_B), 'A has the edit from B on disk');
    // An open page that sync changed on disk only offers a reload, so A starts again before the screen is read.
    await quit();
    browser = await open('a');
    await openMitosis(browser, FROM_B);
    await sync(browser);
    await quit();
  });

  it('keeps a notebook on the other device when its folder becomes a link', async () => {
    assert.ok(existsSync(linked), 'the notebook has its folder');
    mkdirSync(join(root, 'elsewhere'));
    renameSync(linked, moved);
    symlinkSync(moved, linked, 'junction');
    const behind = files(moved);
    const before = files(join(notes('b'), NOTEBOOK));

    await sync(await open('a'));
    await quit();
    const browser = await open('b');
    await sync(browser);

    assert.deepEqual(files(moved), behind, 'the files behind the junction are as they were');
    const kept = files(join(notes('b'), NOTEBOOK));
    const lost = Object.keys(before).filter((path) => !(path in kept));
    assert.deepEqual(lost, [], `B lost ${lost.length} of the ${Object.keys(before).length} files of ${NOTEBOOK}`);
    await openMitosis(browser, FROM_B);
    await quit();
  });

  it('has the same files on both once the folder is back', async () => {
    // Removes the junction alone, never what it points to.
    rmdirSync(linked);
    renameSync(moved, linked);
    await sync(await open('a'));
    await quit();
    await sync(await open('b'));
    await quit();
    assert.deepEqual(files(notes('b')), files(notes('a')));
    assert.ok(onDisk(join(notes('b'), NOTEBOOK), FROM_B), 'the notebook and its note are still there');
  });
});
