import '../state/language';
import { afterEach, describe, expect, it } from 'vitest';
import { setFormatLocale } from './format';
import { settingsStore } from '../state/settings';
import { resetStores } from '../state/store';
import { dateTimeText } from '../editor/commands/insertDate';

const NOON = new Date(2026, 10, 29, 14, 5);

function useLocale(locale: string): void {
  settingsStore.set((before) => ({
    ...before,
    settings: { ...before.settings, language: { ...before.settings.language, locale } },
  }));
}

afterEach(() => {
  resetStores();
  setFormatLocale('en-US');
});

describe('Insert date follows the app language (T2-E02-3)', () => {
  it('keeps the American style by default', () => {
    expect(dateTimeText('date', NOON)).toBe('Nov 29, 2026');
  });

  it.each([
    ['en-GB', '29 Nov 2026'],
    ['fr-FR', '29 nov. 2026'],
  ])('writes the date as %s does', (locale, expected) => {
    useLocale(locale);
    expect(dateTimeText('date', NOON)).toBe(expected);
  });
});
