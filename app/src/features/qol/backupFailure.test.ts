// A backup that did not finish says why, in words (walk 12, T2-E02-12).
import { afterEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ shell: vi.fn(), toast: vi.fn() }));
vi.mock('../../platform/shellqol', () => ({ shellCall: calls.shell }));
vi.mock('../../ui', () => ({ showToast: calls.toast }));
vi.mock('../../app/location', () => ({ navigate: vi.fn() }));

const { backupFailureText, runBackupNow } = await import('./backupNow');

afterEach(() => vi.clearAllMocks());

describe('why the last backup did not finish', () => {
  it('names a backup folder that is not there, as on a removed drive', () => {
    const text = backupFailureText('2026-11-29T10:00:00Z', 'Offline at E:/Backups/Biology (os error 3)');
    expect(text).toMatch(/did not finish/);
    expect(text).toMatch(/backup folder is not available/);
    expect(backupFailureText('2026-11-29T10:00:00Z', 'NotFound at E:/Backups (os error 2)')).toMatch(/not available/);
  });

  it('names a backup folder that cannot be written to', () => {
    for (const error of ['Blocked at E:/Backups (os error 5)', 'ReadOnlyFile at E:/Backups/x']) {
      expect(backupFailureText('2026-11-29T10:00:00Z', error)).toMatch(/can’t save files in the backup folder/);
    }
    expect(backupFailureText('2026-11-29T10:00:00Z', 'DiskFull at E:/Backups')).toMatch(/full/);
  });

  it('keeps the plain sentence for a cause it does not know, and never shows the raw error', () => {
    const text = backupFailureText('2026-11-29T10:00:00Z', 'Io at E:/Backups (os error 1117)');
    expect(text).toMatch(/did not finish/);
    expect(text).not.toMatch(/os error|E:\//);
  });
});

describe('Back up now', () => {
  it('says the backup failed, and why, when the run records a failure', async () => {
    calls.shell.mockImplementation((name: string) =>
      Promise.resolve(
        name === 'backup.status'
          ? { config: { destination: 'E:/Backups' } }
          : { ok: false, at: '2026-11-29T10:00:00Z', error: 'Offline at E:/Backups (os error 3)' },
      ),
    );
    expect(await runBackupNow()).toBe(false);
    expect(calls.toast).toHaveBeenCalledOnce();
    const [toast] = calls.toast.mock.calls[0] as [{ message: string; tone?: string }];
    expect(toast.tone).toBe('danger');
    expect(toast.message).toMatch(/not available/);
  });

  it('says it finished when it did', async () => {
    calls.shell.mockImplementation((name: string) =>
      Promise.resolve(name === 'backup.status' ? { config: { destination: 'E:/Backups' } } : { ok: true }),
    );
    expect(await runBackupNow()).toBe(true);
    expect((calls.toast.mock.calls[0] as [{ message: string }])[0].message).toBe('The backup finished.');
  });
});
