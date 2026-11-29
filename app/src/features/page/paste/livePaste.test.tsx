// A hostile paste on a real page (walk 12 T2-E04-1). The app's Content Security Policy blocks inline handlers. The
// walk still saw one console error per pasted handler: Chromium checks a handler attribute against the policy even
// while it parses into an inert document. Here the test sets a policy of its own and counts the reports.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupPages, renderPage } from '../test/harness';
import { textPageFixture } from '../test/fixtures';

type Flags = { __walkPaste?: string[] };
const flags = () => window as unknown as Flags;

afterEach(async () => {
  delete flags().__walkPaste;
  await cleanupPages();
});

const MARK = "(window.__walkPaste??=[]).push('hit')";
const HOSTILE = [
  `<p onclick="${MARK}">One <b onmouseover="${MARK}">two</b></p>`,
  `<img alt="" src="x" onerror="${MARK}">`,
  `<svg><image href="x" onerror="${MARK}"></image></svg>`,
  `<script>${MARK}</script>`,
  '<a href="javascript:void 0">link</a>',
].join('');

describe('hostile paste', () => {
  it('parses no handler from the pasted HTML, so the policy reports nothing', async () => {
    const violations: string[] = [];
    document.addEventListener('securitypolicyviolation', (event) =>
      violations.push(`${event.violatedDirective} ${event.sourceFile}:${event.lineNumber}`),
    );
    const meta = document.head.appendChild(document.createElement('meta'));
    meta.httpEquiv = 'Content-Security-Policy';
    meta.content = "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:";
    const fixture = textPageFixture('Paste here');
    const page = await renderPage({ fixture });
    const block = fixture.page.blocks[0].id;
    await page.type(block, ' ');
    const root = page.editRoot(block);
    const data = new DataTransfer();
    data.setData('text/html', HOSTILE);
    data.setData('text/plain', 'One two link');
    root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(page.wrapper(block).textContent).toContain('two'), { timeout: 10_000 });
    // Let any image that started to load fail and fire its handler.
    await new Promise((done) => setTimeout(done, 500));
    expect(violations).toEqual([]);
    expect(flags().__walkPaste ?? []).toEqual([]);
    expect(page.wrapper(block).innerHTML).not.toMatch(/onclick|onmouseover|onerror|javascript:/);
  });
});
