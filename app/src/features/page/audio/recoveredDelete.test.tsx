// A recording recovered after a crash can be deleted (walk 12 T4-E06-4): with its own Delete recording button, and
// with the Delete key once a click on the card has focused the block. Both ask first, and both take the block, its
// entry, and its files out of the page in one step that Undo brings back.
import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { AssetJson, BlockJson } from '../../../services/pages/types';
import { textPageFixture } from '../test/fixtures';
import { cleanupPages, renderPage } from '../test/harness';
import { whenViewReady } from '../tables/lazyView';
import { RECORDING_TYPE } from './state';
import '../register';

afterEach(() => cleanupPages());

const AT = '2026-10-01T09:00:00.000Z';
const RECORDING = '01k6f0000000000000000r0002';

function recoveredPage(pageId: string) {
  const fixture = textPageFixture('Lecture');
  // Each test opens its own page: the recordings store adopts a page once per id.
  fixture.page.id = pageId;
  const asset: AssetJson = {
    file: 'assets/partial.ogg',
    mime: 'audio/ogg',
    bytes: 4096,
    sha256: '0'.repeat(64),
    name: 'partial.ogg',
    created: AT,
  };
  fixture.page.assets = { ogg2: asset };
  const block: BlockJson = {
    id: RECORDING,
    type: RECORDING_TYPE,
    order: 'a1',
    created: AT,
    modified: AT,
    data: { recording: 'r2' },
  };
  fixture.page.blocks.push(block);
  const timeline = { anchors: [{ frame: 0, timeNs: 0 }], frames: 48_000 * 36 };
  fixture.page.view = {
    recordings: {
      r2: {
        id: 'r2',
        state: 'recovered',
        started: AT,
        startedNs: 0,
        endedNs: 36e9,
        pauses: [],
        tracks: [{ kind: 'microphone', asset: 'ogg2', timeline, silenceFrames: 0, droppedPackets: 0 }],
      },
    },
  };
  return fixture;
}

async function shown(pageId: string) {
  const page = await renderPage({ fixture: recoveredPage(pageId) });
  const wrapper = page.wrapper(RECORDING);
  await whenViewReady(wrapper);
  await expect.poll(() => wrapper.textContent, { timeout: 10_000 }).toContain('Recovered after the app stopped');
  return { page, wrapper };
}

describe('a recovered recording', () => {
  it('has a Delete recording button that asks, then removes the block, its entry and its files', async () => {
    const { page, wrapper } = await shown('01k6f0000000000000000p0011');
    const button = within(wrapper).getByRole('button', { name: 'Delete recording' });
    expect(button.tabIndex).toBe(0);
    await userEvent.click(button);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /Delete/ }));
    await expect.poll(() => page.mounted.layer.view(RECORDING), { timeout: 10_000 }).toBeFalsy();
    const held = page.service.held(page.page.id)!;
    expect(held.blocks.some((block) => block.id === RECORDING)).toBe(false);
    expect((held.view as { recordings?: Record<string, unknown> }).recordings?.r2 ?? null).toBeNull();
    expect(held.assets.ogg2).toBeUndefined();
  });

  it('deletes with the Delete key after a click on the card', async () => {
    const { page, wrapper } = await shown('01k6f0000000000000000p0012');
    await userEvent.click(within(wrapper).getByText(/Recovered after the app stopped/));
    await userEvent.keyboard('{Delete}');
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /Delete/ }));
    await expect.poll(() => page.mounted.layer.view(RECORDING), { timeout: 10_000 }).toBeFalsy();
  });
});
