// A deleted recording's audio and timeline files go once the delete is final (walk 13 T4-E06-4). That is when its
// page closes or the app exits, not while Undo can still bring it back. This holds for a recovered recording's own
// Delete recording button and for the Delete key on any recording.
import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { commandContext } from '../../../commands/registry';
import type { RecordingEntry } from '../../../core/audio';
import { beforeExit } from '../../../registries';
import type { AssetJson, BlockJson } from '../../../services/pages/types';
import { selectOnPage } from '../seams/selectionStore';
import { textPageFixture } from '../test/fixtures';
import { cleanupPages, renderPage } from '../test/harness';
import { whenViewReady } from '../tables/lazyView';
import { heldDeletedFiles } from './deletedFiles';
import { RECORDING_TYPE } from './state';
import '../register';

afterEach(() => cleanupPages());

const AT = '2026-10-01T09:00:00.000Z';
const RECORDING = '01k6f0000000000000000r0003';

function recordingPage(pageId: string, state: 'recovered' | 'complete') {
  const fixture = textPageFixture('Lecture');
  fixture.page.id = pageId;
  const asset = (name: string): AssetJson => ({
    file: `assets/${name}`,
    mime: 'audio/ogg',
    bytes: 4096,
    sha256: '0'.repeat(64),
    name,
    created: AT,
  });
  fixture.page.assets = { ogg3: asset('mic.ogg'), ogg4: asset('mic-enhanced.ogg') };
  const block: BlockJson = {
    id: RECORDING,
    type: RECORDING_TYPE,
    order: 'a1',
    created: AT,
    modified: AT,
    data: { recording: 'r3' },
  };
  fixture.page.blocks.push(block);
  const timeline = { anchors: [{ frame: 0, timeNs: 0 }], frames: 48_000 * 36 };
  const track = (id: string) => ({ kind: 'microphone', asset: id, timeline, silenceFrames: 0, droppedPackets: 0 });
  fixture.page.view = {
    recordings: {
      r3: {
        id: 'r3',
        state,
        started: AT,
        startedNs: 0,
        endedNs: 36e9,
        pauses: [],
        tracks: [track('ogg3')],
        enhanced: { tracks: [track('ogg4')] },
      },
    },
  };
  return fixture;
}

async function shown(pageId: string, state: 'recovered' | 'complete') {
  const page = await renderPage({ fixture: recordingPage(pageId, state) });
  const wrapper = page.wrapper(RECORDING);
  await whenViewReady(wrapper);
  const deleteFiles = vi.spyOn(commandContext('commandBar').platform.audio, 'deleteFiles');
  return { page, wrapper, deleteFiles };
}

/** Selects the block and runs Delete, as the Delete key does on a selected block. */
async function deleteBySelection(page: Awaited<ReturnType<typeof renderPage>>): Promise<void> {
  selectOnPage({ blocks: [RECORDING], strokes: [] });
  page.mounted.objects.command('delete');
  await confirmDelete();
}

async function confirmDelete(): Promise<void> {
  const dialog = await screen.findByRole('dialog');
  await userEvent.click(within(dialog).getByRole('button', { name: /Delete/ }));
}

const assetsOf = (calls: [string, RecordingEntry][]) => calls.flatMap(([, entry]) => entry.tracks.map((t) => t.asset));

describe('the files of a deleted recording', () => {
  it('go when the page closes after Delete recording on a recovered recording', async () => {
    const { page, wrapper, deleteFiles } = await shown('01k6f0000000000000000p0021', 'recovered');
    await expect.poll(() => wrapper.textContent, { timeout: 10_000 }).toContain('Recovered after the app stopped');
    await userEvent.click(within(wrapper).getByRole('button', { name: 'Delete recording' }));
    await confirmDelete();
    await expect.poll(() => page.mounted.layer.view(RECORDING), { timeout: 10_000 }).toBeFalsy();
    // Undo can still bring it back, so the files stay.
    expect(deleteFiles).not.toHaveBeenCalled();
    expect(heldDeletedFiles()).toContain('r3');
    await page.destroy();
    await expect.poll(() => assetsOf(deleteFiles.mock.calls).sort(), { timeout: 10_000 }).toEqual(['ogg3', 'ogg4']);
    expect(deleteFiles.mock.calls[0]![0]).toBe('memory://recordings/01k6f0000000000000000p0021');
  });

  it('go when the page closes after Delete on a finished recording, which leaves the page in one step', async () => {
    const { page, deleteFiles } = await shown('01k6f0000000000000000p0022', 'complete');
    await deleteBySelection(page);
    await expect.poll(() => page.mounted.layer.view(RECORDING), { timeout: 10_000 }).toBeFalsy();
    const held = page.service.held(page.page.id)!;
    await expect.poll(() => (held.view as { recordings?: Record<string, unknown> }).recordings?.r3 ?? null).toBeNull();
    expect(page.service.held(page.page.id)!.assets.ogg3).toBeUndefined();
    expect(page.service.held(page.page.id)!.assets.ogg4).toBeUndefined();
    expect(deleteFiles).not.toHaveBeenCalled();
    await page.destroy();
    await expect.poll(() => assetsOf(deleteFiles.mock.calls).sort(), { timeout: 10_000 }).toEqual(['ogg3', 'ogg4']);
  });

  it('stay when Undo brought the recording back before the page closed', async () => {
    const { page, deleteFiles } = await shown('01k6f0000000000000000p0023', 'complete');
    await deleteBySelection(page);
    await expect.poll(() => page.mounted.layer.view(RECORDING), { timeout: 10_000 }).toBeFalsy();
    await page.mounted.sync.undo();
    await expect.poll(() => page.service.held(page.page.id)!.assets.ogg3, { timeout: 10_000 }).toBeTruthy();
    await page.destroy();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(deleteFiles).not.toHaveBeenCalled();
    expect(heldDeletedFiles()).not.toContain('r3');
  });

  it('go before the app exits while the page is still open', async () => {
    const { page, deleteFiles } = await shown('01k6f0000000000000000p0024', 'complete');
    await deleteBySelection(page);
    await expect.poll(() => page.mounted.layer.view(RECORDING), { timeout: 10_000 }).toBeFalsy();
    const hook = beforeExit.list().find((candidate) => candidate.id === 'audio.deletedFiles');
    expect(hook).toBeDefined();
    expect(await hook!.run('close')).toEqual({ ok: true });
    expect(assetsOf(deleteFiles.mock.calls).sort()).toEqual(['ogg3', 'ogg4']);
  });
});
