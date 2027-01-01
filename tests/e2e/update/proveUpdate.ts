// Proves that a published beta updates itself to the next one with nobody clicking in the app. It starts the public
// release file of --from on a new profile with a small notebook. Then it waits for the app to find, download, and
// stage the update from the real manifest, and closes the window as a person does. The file on disk must then be the
// --to release, which must start healthy with the notes unchanged.
//
// Nothing here uses a test manifest, a changed build, or a debug hook. .github/workflows/update-proof.yml runs it on
// Windows and Linux. It needs no packages.
//
//   node tests/e2e/update/proveUpdate.ts --to v0.1.0-beta.16 [--from v0.1.0-beta.14] [--channel stable]
//
// Exit codes: 0 the update happened, 3 no update was staged in time while the app ran, 1 anything else. On the
// stable channel the run must end with 3, which shows that this test can fail.

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    from: { type: 'string', default: '' },
    to: { type: 'string' },
    channel: { type: 'string', default: 'beta' },
    wait: { type: 'string', default: '8' },
  },
});

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const REPO = process.env.GITHUB_REPOSITORY ?? 'XrxcGH/OpenNote';
const WINDOWS = process.platform === 'win32';
const FILE = WINDOWS ? 'OpenNote_Windows64.exe' : 'OpenNote_Linux.AppImage';
const OUT = join(ROOT, 'tests', 'e2e', 'logs', `update-proof-${args.channel}`);
const NOTE_TEXT = 'The light reactions take place in the';
const NOT_STAGED = 3;

const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'opennote-update-'));
const exe = join(work, 'app', FILE);
const profile = join(work, 'profile');
const notes = join(profile, 'Documents', 'OpenNote');
const updates = join(profile, 'local', 'updates');
const logFile = join(profile, 'local', 'logs', 'opennote.log');
const appOutput = join(OUT, 'app-output.log');

const say = (text: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${text}`);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

class Failure extends Error {
  code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

function check(ok: unknown, message: string): void {
  if (!ok) throw new Failure(message);
  say(`OK: ${message}`);
}

async function waitFor<T>(what: string, seconds: number, probe: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const found = await probe();
    if (found) return found as NonNullable<T>;
    if (Date.now() > deadline) throw new Failure(`Timed out after ${seconds} s waiting for ${what}.`);
    await sleep(2000);
  }
}

// Releases.

interface Release {
  tag_name: string;
  draft: boolean;
  published_at: string;
  assets: { name: string }[];
}

async function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Failure(`${url} answered ${response.status}.`);
  return response;
}

const download = (tag: string, name: string) => get(`https://github.com/${REPO}/releases/download/${tag}/${name}`);

/** The newest published release before `to` that has this system's file. */
async function earlierThan(to: string): Promise<string> {
  const token = process.env.GITHUB_TOKEN;
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const url = `https://api.github.com/repos/${REPO}/releases?per_page=50`;
  const all = (await (await get(url, headers)).json()) as Release[];
  const published = all.filter(
    (release) =>
      !release.draft && [FILE, 'SHA256SUMS.txt'].every((name) => release.assets.some((a) => a.name === name)),
  );
  const target = published.find((release) => release.tag_name === to);
  if (!target) throw new Failure(`${to} isn't a published release with ${FILE}.`);
  const earlier = published
    .filter((release) => release.published_at < target.published_at)
    .sort((a, b) => b.published_at.localeCompare(a.published_at))[0];
  if (!earlier) throw new Failure(`No published release before ${to} has ${FILE}.`);
  return earlier.tag_name;
}

async function releasedHash(tag: string): Promise<string> {
  const sums = await (await download(tag, 'SHA256SUMS.txt')).text();
  const line = sums.split(/\r?\n/).find((entry) => entry.endsWith(`  ${FILE}`));
  if (!line) throw new Failure(`${tag}'s SHA256SUMS.txt doesn't name ${FILE}.`);
  return line.slice(0, 64);
}

// The profile: finished setup, the update settings a person could choose, and one notebook made from the format
// fixtures (docs/format/fixtures), cut down to one section with one page.

function seed(): void {
  const json = (path: string, value: unknown) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify(value, null, 2));
  };
  const fixture = join(ROOT, 'docs', 'format', 'fixtures', 'nb', 'v1');
  const read = (...parts: string[]) => JSON.parse(readFileSync(join(fixture, ...parts), 'utf8'));
  const section = '01m3sa1asr0000000000002n26';
  const page = '01m3sa43ng000000000000rmsv';
  const book = join(notes, 'Biology');
  const notebook = read('notebook.json');
  delete notebook.groups;
  json(join(book, 'notebook.json'), notebook);
  const sectionJson = read(section, 'section.json');
  delete sectionJson.group;
  sectionJson.pages = sectionJson.pages.filter((entry: { id: string }) => entry.id === page);
  delete sectionJson.pages[0].parent;
  json(join(book, section, 'section.json'), sectionJson);
  cpSync(join(fixture, section, page), join(book, section, page), { recursive: true });
  // Version 3 is what Beta 15 and later write. A lower version with "stable" would be moved to "beta" once.
  json(join(profile, 'roaming', 'settings.json'), {
    schemaVersion: args.channel === 'stable' ? 3 : 1,
    minWriterSchema: 1,
    updates: { channel: args.channel, install: 'auto' },
    storage: { notesFolder: notes },
  });
  json(join(profile, 'local', 'state.json'), { stateVersion: 1, setup: { status: 'done' } });
  // The crash report question, answered, so its dialog doesn't cover the notebook.
  json(join(profile, 'local', 'privacy.json'), {
    crashReports: { consent: { decision: 'declined', wordingVersion: 1 } },
  });
}

function files(folder: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    found.set(relative(folder, path).replaceAll('\\', '/'), sha256(path));
  }
  return found;
}

// The app.

let app: ChildProcess | undefined;
const running = () => app !== undefined && app.exitCode === null && app.signalCode === null;
const ending = () => (app?.signalCode ? `signal ${app.signalCode}` : `code ${app?.exitCode}`);

function start(): void {
  const env: NodeJS.ProcessEnv = { ...process.env, OPENNOTE_PROFILE_DIR: profile };
  delete env.GITHUB_TOKEN;
  const output = openSync(appOutput, 'a');
  app = spawn(exe, [], { env, stdio: ['ignore', output, output] });
  app.on('error', (error) => say(`The app didn't start: ${error.message}`));
  say(`Started ${FILE}, process ${app.pid}.`);
}

const powershell = (script: string) =>
  execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();

/** Asks the window to close, as its close button does (WM_CLOSE), and waits for the process to end. */
async function closeWindow(): Promise<void> {
  if (!running()) throw new Failure('The app ended before its window was closed.');
  if (WINDOWS) {
    const sent = powershell(`(Get-Process -Id ${app!.pid}).CloseMainWindow()`);
    check(sent === 'True', 'the window took the close request');
  } else {
    execFileSync('wmctrl', ['-c', 'OpenNote']);
  }
  await waitFor('the app to end after its window closed', 60, () => !running());
  say(`The app ended with ${ending()}.`);
}

function screenshot(name: string): void {
  const path = join(OUT, `${name}.png`);
  try {
    if (WINDOWS) {
      powershell(
        'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ' +
          '$s = [System.Windows.Forms.SystemInformation]::VirtualScreen; ' +
          '$b = New-Object System.Drawing.Bitmap $s.Width, $s.Height; ' +
          '$g = [System.Drawing.Graphics]::FromImage($b); ' +
          '$g.CopyFromScreen($s.Location, [System.Drawing.Point]::Empty, $s.Size); ' +
          `$b.Save('${path}')`,
      );
    } else {
      execFileSync('import', ['-window', 'root', path]);
    }
  } catch (error) {
    say(`No screenshot: ${(error as Error).message}`);
  }
}

/** On Windows, reads the window through UI Automation, so "the notebook is there" is what a person sees. */
async function showsNotebook(when: string): Promise<void> {
  if (!WINDOWS) return;
  const script =
    'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; $ui = "System.Windows.Automation"; ' +
    `$handle = (Get-Process -Id ${app!.pid}).MainWindowHandle; ` +
    '$element = "$ui.AutomationElement" -as [type]; $root = $element::FromHandle($handle); ' +
    '$name = New-Object "$ui.PropertyCondition" $element::NameProperty, \'Biology\'; ' +
    "if ($root.FindFirst('Descendants', $name)) { 'yes' } else { " +
    "$root.FindAll('Descendants', [System.Windows.Automation.Condition]::TrueCondition) | " +
    "ForEach-Object { $_.Current.ControlType.ProgrammaticName + ': ' + $_.Current.Name } }";
  let seen = '';
  try {
    await waitFor(`the window to show the notebook ${when}`, 60, () => (seen = powershell(script)) === 'yes');
  } catch (error) {
    say(`--- what the window holds\n${seen.slice(0, 4000)}`);
    throw error;
  }
  say(`OK: the window shows the notebook ${when}`);
}

const readState = () => {
  try {
    return JSON.parse(readFileSync(join(updates, 'state.json'), 'utf8'));
  } catch {
    return {};
  }
};

const log = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');

function keep(): void {
  const copy = (from: string, name: string) => existsSync(from) && copyFileSync(from, join(OUT, name));
  copy(logFile, 'opennote.log');
  copy(join(updates, 'state.json'), 'updates-state.json');
  copy(join(profile, 'roaming', 'settings.json'), 'settings.json');
  if (existsSync(notes)) cpSync(notes, join(OUT, 'notes'), { recursive: true });
  if (existsSync(appOutput)) say(`--- the app's own output\n${readFileSync(appOutput, 'utf8').slice(-3000)}`);
  say(`--- opennote.log\n${log().slice(-6000)}`);
  say(`--- updates/state.json\n${JSON.stringify({ ...readState(), staged: readState().staged?.version })}`);
}

/** Waits for the app to stage `version` by itself. Without it in time, closes the app, and ends with code 3. */
async function waitForStaged(version: string, fromHash: string): Promise<void> {
  const deadline = Date.now() + Number(args.wait) * 60_000;
  while (readState().staged?.version !== version) {
    if (!running()) throw new Failure(`The app ended by itself (${ending()}) before staging.`);
    if (Date.now() > deadline) {
      const checked = Boolean(readState().lastCheck) || log().includes('The update check failed');
      screenshot('not-staged');
      await closeWindow();
      check(sha256(exe) === fromHash, 'closing left the old version in place');
      if (!checked) throw new Failure('The app never checked for an update.');
      throw new Failure(`No update to ${version} was staged within ${args.wait} minutes.`, NOT_STAGED);
    }
    await sleep(2000);
  }
}

async function main(): Promise<void> {
  const to = args.to;
  if (!to) throw new Failure('Give --to, the release tag to update to.');
  const from = args.from || (await earlierThan(to));
  const [toVersion, fromVersion] = [to.replace(/^v/, ''), from.replace(/^v/, '')];
  say(`Update proof on ${process.platform}, ${args.channel} channel: ${from} -> ${to}`);
  check(from !== to, 'the two releases differ');

  // The channel manifest is replaced just after a release is published.
  await waitFor(`the beta channel to offer ${toVersion}`, 600, async () => {
    const url = `https://github.com/${REPO}/releases/download/channel-manifests/beta.json`;
    const offered = ((await (await get(url)).json()) as { version: string }).version;
    say(`The beta channel offers ${offered}.`);
    return offered === toVersion;
  });

  const [fromHash, toHash] = [await releasedHash(from), await releasedHash(to)];
  mkdirSync(join(work, 'app'), { recursive: true });
  writeFileSync(exe, Buffer.from(await (await download(from, FILE)).arrayBuffer()));
  chmodSync(exe, 0o755);
  check(sha256(exe) === fromHash, `the downloaded ${from} file matches its release checksum`);
  const productVersion = () => (WINDOWS ? powershell(`(Get-Item '${exe}').VersionInfo.ProductVersion`) : 'n/a');
  say(`Version before: ${fromVersion} (file version ${productVersion()}), sha256 ${fromHash}`);
  seed();
  const before = files(notes);

  start();
  await waitForStaged(toVersion, fromHash);
  say(`Staged: ${readState().staged.version}, sha256 ${readState().staged.sha256}`);
  check(readState().staged.sha256 === toHash, `the staged file is ${to}'s release file`);
  await showsNotebook('before the update');
  screenshot('staged');

  await closeWindow();
  check(sha256(exe) === toHash, `the file on disk is now byte-identical to ${to}'s ${FILE}`);
  const swapped = readState();
  check(swapped.previous?.version === fromVersion, `the updater kept ${fromVersion} as the previous version`);
  check(swapped.pending?.version === toVersion, `${toVersion} is waiting for its first healthy start`);

  say(`Version after: ${toVersion} (file version ${productVersion()})`);
  start();
  // Only a running copy of the new version clears its own pending record, 5 s after it is ready.
  await waitFor(`${toVersion} to count its start as healthy`, 120, () => {
    if (!running()) throw new Failure(`The new version ended by itself (${ending()}).`);
    return !readState().pending;
  });
  await showsNotebook('after the update');
  await sleep(60_000);
  screenshot('updated');
  check(running(), 'the new version was still running a minute after its healthy start');
  const healthy = readState();
  check(!healthy.rolledBack && !healthy.blockedVersions?.length, 'nothing was rolled back');
  await closeWindow();
  check(sha256(exe) === toHash, 'the new version is still the file on disk');

  const after = files(notes);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    // The one known change: the app adds the notebook's index.md, a table of contents it derives from the other
    // files (docs/format, section 11.4). The seeded notebook has none.
    (name) => before.get(name) !== after.get(name) && !(name === 'Biology/index.md' && !before.has(name)),
  );
  say(`Notes files: ${before.size} before, ${after.size} after, changed or added: ${changed.join(', ') || 'none'}`);
  check(changed.length === 0, 'the notes are unchanged, byte for byte, apart from the new index.md');
  const pageFile = [...after.keys()].find((name) => name.endsWith('page.json'))!;
  check(readFileSync(join(notes, pageFile), 'utf8').includes(NOTE_TEXT), 'the page still holds its text');
  say(`PASS: ${from} updated itself to ${to}.`);
}

mkdirSync(OUT, { recursive: true });
try {
  await main();
  keep();
} catch (error) {
  say(`FAIL: ${(error as Error).message}`);
  if (running()) screenshot('failed');
  keep();
  process.exitCode = error instanceof Failure ? error.code : 1;
} finally {
  // Only after a failure: the app this script started is still open.
  if (running()) app!.kill();
}
