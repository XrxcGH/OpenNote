import { describe, expect, it, vi } from 'vitest';
import { PageServiceError } from '../../services/pages/types';
import type { PageErrorCode } from '../../services/pages/types';
import { explainOpenFailure, notesFolderGone, openFailureOf, openFailureText } from './openFailure';

const failed = (code: string) => new PageServiceError(code as PageErrorCode, 'x');

describe('why a page could not open', () => {
  it('names a damaged page file and offers the saved version', () => {
    const failure = openFailureOf(failed('damaged'));
    expect(failure).toBe('damaged');
    expect(openFailureText(failure)).toMatch(/page\.json\) is damaged/);
    expect(openFailureText(failure)).toMatch(/last saved version/);
  });

  it('says a page from a newer OpenNote is left unchanged', () => {
    const failure = openFailureOf(failed('newerFormat'));
    expect(failure).toBe('newerFormat');
    expect(openFailureText(failure)).toMatch(/newer version of OpenNote/);
    expect(openFailureText(failure)).toMatch(/left unchanged/);
  });

  it('keeps the general message for anything else', () => {
    expect(openFailureText(openFailureOf(new Error('x')))).toMatch(/couldn’t be opened/);
    expect(openFailureOf(null)).toBe('other');
  });
});

describe('a page that could not open because the notes folder is gone (T2-E02-10)', () => {
  const install = (kind: 'ok' | 'willCreate', proposed = 'D:/Notes') => ({
    status: vi.fn(() => Promise.resolve({ proposedNotesFolder: proposed })),
    checkNotesFolder: vi.fn(() => Promise.resolve({ kind })),
  });

  it('says the folder is gone when the folder in use is missing', async () => {
    const host = install('willCreate');
    const failure = await explainOpenFailure(failed('notFound'), () => notesFolderGone(host, 'D:/Chosen'));
    expect(failure).toBe('folderMissing');
    expect(host.checkNotesFolder).toHaveBeenCalledWith('D:/Chosen');
    expect(openFailureText(failure)).toMatch(/notes folder/);
    expect(openFailureText(failure)).toMatch(/choose/i);
  });

  it('checks the default folder when none is chosen', async () => {
    const host = install('willCreate');
    expect(await notesFolderGone(host, null)).toBe(true);
    expect(host.checkNotesFolder).toHaveBeenCalledWith('D:/Notes');
    expect(await notesFolderGone(install('willCreate', ''), null)).toBe(false);
  });

  it('keeps the general message while the folder is there', async () => {
    const host = install('ok');
    expect(await explainOpenFailure(failed('io'), () => notesFolderGone(host, 'D:/Chosen'))).toBe('other');
  });

  it('does not ask about the folder for a damaged page, or when the check fails', async () => {
    const probe = vi.fn(() => Promise.resolve(true));
    expect(await explainOpenFailure(failed('damaged'), probe)).toBe('damaged');
    expect(probe).not.toHaveBeenCalled();
    expect(await explainOpenFailure(failed('io'), () => Promise.reject(new Error('x')))).toBe('other');
  });
});
