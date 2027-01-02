// @vitest-environment jsdom
// The consent screen takes focus, so it must not open while someone types.
import { expect, it, vi } from 'vitest';
import type { Platform } from '../../platform/types';
import { installDiagnostics } from './install';

const showConsent = vi.hoisted(() => vi.fn());
vi.mock('./openers', () => ({ showConsent }));
vi.mock('../../app/flags', () => ({ isEnabled: () => true }));
vi.mock('./runtime', () => ({
  refreshPrivacy: () => Promise.resolve(),
  consentStore: { get: () => ({ decision: 'unasked', wordingVersion: 0, decidedUnix: null }) },
  privacyStore: { get: () => ({ reset: false }) },
  safeModeStore: { set: () => undefined },
}));

it('waits for a pause in typing before it asks about crash reports', async () => {
  vi.useFakeTimers();
  const stop = installDiagnostics({ boot: { channel: 'beta' }, diagnostics: {} } as unknown as Platform);
  await vi.advanceTimersByTimeAsync(1000);
  for (let key = 0; key < 10; key++) {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(showConsent).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  await vi.dynamicImportSettled();
  expect(showConsent).toHaveBeenCalledOnce();
  stop();
  vi.useRealTimers();
});
