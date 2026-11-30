// A damaged privacy file is never reset in silence (walk 12, T1-E01-2).
import { afterEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../../ui', () => ({ showToast: toast }));

const { noticePrivacyReset } = await import('./install');
const { privacyStore } = await import('./runtime');

afterEach(() => {
  toast.mockClear();
  privacyStore.set({ workOffline: false, reportEndpoint: '', reportSentUnix: null });
});

describe('the notice of a privacy file that was reset', () => {
  it('tells the person that Work offline is on and offers the settings', () => {
    privacyStore.set({ workOffline: true, reportEndpoint: '', reportSentUnix: null, reset: true });
    expect(noticePrivacyReset()).toBe(true);
    const [shown] = toast.mock.calls[0] as [{ message: string; action?: { label: string } }];
    expect(shown.message).toMatch(/damaged/);
    expect(shown.message).toMatch(/privacy.json/);
    expect(shown.message).toMatch(/Work offline/);
    expect(shown.action?.label).toBe('Open privacy settings');
  });

  it('says nothing after a normal start', () => {
    privacyStore.set({ workOffline: true, reportEndpoint: '', reportSentUnix: null });
    expect(noticePrivacyReset()).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });
});
