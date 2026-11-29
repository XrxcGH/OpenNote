// Numbers, dates, and times in the docs/BRAND.md style: "3 pages", "2:05 PM", and "Sep 30, 2026". The locale is set
// here, in one place, until Phase 13 adds others.

const LOCALE = 'en-US';

const dates = new Intl.DateTimeFormat(LOCALE, { month: 'short', day: 'numeric', year: 'numeric' });
const times = new Intl.DateTimeFormat(LOCALE, { hour: 'numeric', minute: '2-digit' });
const numbers = new Intl.NumberFormat(LOCALE);

let active = LOCALE;

/** Sets the style dates and times are written in: the app language (state/language keeps it current). */
export function setFormatLocale(locale: string): void {
  active = locale;
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();
const timeFormats = new Map<string, Intl.DateTimeFormat>();

function cached(
  cache: Map<string, Intl.DateTimeFormat>,
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  let format = cache.get(locale);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat(locale, options);
    } catch {
      format = new Intl.DateTimeFormat(LOCALE, options);
    }
    cache.set(locale, format);
  }
  return format;
}

/** "Sep 30, 2026", in the local time zone. The app language decides the style unless a locale is passed. */
export function formatDate(iso: string, locale: string = active): string {
  if (locale === LOCALE) return dates.format(new Date(iso));
  return cached(dateFormats, locale, { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(iso));
}

/** "2:05 PM", in the local time zone. The app language decides the style unless a locale is passed. */
export function formatTime(iso: string, locale: string = active): string {
  if (locale === LOCALE) return times.format(new Date(iso));
  return cached(timeFormats, locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
}

/** "1,000". */
export function formatNumber(n: number): string {
  return numbers.format(n);
}
