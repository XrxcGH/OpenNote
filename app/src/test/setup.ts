// Runs before every component test file (the `components` Vitest project).
// A console error or warning fails the test that caused it (ARCHITECTURE.md section 21.2). After each test the
// rendered tree goes, and renderApp's listeners and every store reset.

// The app's own style sheets, in the order main.tsx loads them, so sizes, colors, and focus rings are real.
import '../styles/layers.css';
import '../theme/fonts';
import '../theme/tokens.css';
import '../styles/base.css';
import { cleanup, configure, getConfig } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { disposeApp } from './render';

// base.css clips the window because the app never scrolls it; most component tests render bare components that
// do, and the Playwright suite holds the full-app layout.
const scrollable = document.createElement('style');
scrollable.textContent = 'html, body, #root { overflow: visible; }';
document.head.append(scrollable);

// Finding a row can wait for the notes service and the tree's first load, which a loaded machine slows.
// While a search waits, a failed try says only what is missing. Printing the page each time takes seconds on a long
// list, such as the 2,000 rows of two shortcut lists. When the time is up, the page is printed once.
configure(({ getElementError }) => ({
  asyncUtilTimeout: 5000,
  getElementError: (message, container) =>
    (getConfig() as { _disableExpensiveErrorDiagnostics?: boolean })._disableExpensiveErrorDiagnostics
      ? Object.assign(new Error(message ?? ''), { name: 'TestingLibraryElementError' })
      : getElementError(message, container),
}));

let problems: string[] = [];

beforeEach(() => {
  // The theme choice outlasts a test in localStorage, and every test file shares the page's storage, so the theme
  // a test starts with would otherwise depend on which test ran before it.
  localStorage.clear();
  problems = [];
  for (const level of ['error', 'warn'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      problems.push(`console.${level}: ${args.map(String).join(' ')}`);
    });
  }
});

afterEach(() => {
  cleanup();
  disposeApp();
  vi.restoreAllMocks();
  if (problems.length > 0) throw new Error(problems.join('\n'));
});
