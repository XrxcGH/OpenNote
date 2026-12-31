// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { applyElementData, parseTextBlock } from '../markdown';
import { renderStatic, renderStaticSliced } from './dom';
import { markSpecs, nodeSpecs, tableNodeSpecs } from './specs';

describe('static DOM', () => {
  it('renders a document through the schema, never as HTML text', () => {
    const into = document.createElement('div');
    renderStatic(parseTextBlock('# Hi\n\nSome *this* and <script>alert(1)</script>'), into);
    expect(into.querySelector('h1')?.textContent).toBe('Hi');
    expect(into.querySelector('script')).toBeNull();
    expect(into.querySelector('em')?.textContent).toBe('this');
  });

  it('adds the empty line the editor keeps below a last equation', () => {
    const into = document.createElement('div');
    renderStatic(parseTextBlock('Before\n\n$$\nx^2\n$$'), into);
    expect([...into.children].map((child) => child.tagName)).toEqual(['P', 'DIV', 'P']);
    renderStatic(parseTextBlock('$$\nx^2\n$$\n\nAfter'), into);
    expect([...into.children].map((child) => child.tagName)).toEqual(['DIV', 'P']);
  });

  it('draws each task with its checkbox, which cannot be toggled before the editor mounts', () => {
    const into = document.createElement('div');
    renderStatic(parseTextBlock('- [ ] open\n- [x] done\n  - [x] nested\n- plain'), into);
    const boxes = [...into.querySelectorAll<HTMLInputElement>('li[data-checked] > span > input[type="checkbox"]')];
    expect(boxes.map((box) => [box.getAttribute('aria-label'), box.checked])).toEqual([
      ['open', false],
      ['done', true],
      ['nested', true],
    ]);
    boxes[0].click();
    expect(boxes[0].checked).toBe(false);
    expect(boxes[0].getAttribute('aria-disabled')).toBe('true');
    expect(into.querySelectorAll('input')).toHaveLength(3);
    expect(into.textContent).toBe('opendonenestedplain');
  });

  it('renders in slices and stops when aborted', async () => {
    const items = ['one', 'two', 'three'].map((text) => ({
      doc: parseTextBlock(text),
      into: document.createElement('div'),
    }));
    await renderStaticSliced(items, 0, new AbortController().signal);
    expect(items.map(({ into }) => into.textContent)).toEqual(['one', 'two', 'three']);
    const stop = new AbortController();
    stop.abort();
    await expect(renderStaticSliced(items, 0, stop.signal)).rejects.toBeDefined();
  });
});

describe('specs', () => {
  it('lists every node and mark of both schemas', () => {
    expect(Object.keys(nodeSpecs)).toContain('callout');
    expect(Object.keys(tableNodeSpecs)).toEqual(expect.arrayContaining(['table', 'tableCell', 'paragraph']));
    expect(Object.keys(markSpecs)[0]).toBe('float');
  });
});

describe('static paragraph direction, language, and hyphenation', () => {
  // Hand-worked from text DESIGN.md 2.2: start is the right edge of a right-to-left paragraph, a paragraph's own
  // hyphenate wins over the page's default, and the attributes are the ones the editor's decorations write.
  const doc = () =>
    applyElementData(parseTextBlock('one\n\ntwo\n\nthree'), {
      ids: ['a', 'b', 'c'],
      paras: { a: { dir: 'rtl', lang: 'ar-EG', align: 'start' }, b: { lang: 'zxx', hyphenate: false } },
    });

  it('writes dir, lang, the physical side, and hyphens on a paragraph that is not mounted', () => {
    const into = document.createElement('div');
    renderStatic(doc(), into, undefined, { direction: { hyphenate: true } });
    const [a, b, c] = [...into.querySelectorAll('p')];
    expect(a.getAttribute('dir')).toBe('rtl');
    expect(a.getAttribute('lang')).toBe('ar-EG');
    expect(a.style.textAlign).toBe('right');
    expect(a.getAttribute('style')).toContain('hyphens: auto');
    expect(b.getAttribute('lang')).toBe('zxx');
    expect(b.getAttribute('style')).toContain('hyphens: manual');
    expect(c.getAttribute('style')).toContain('hyphens: auto');
    expect(c.hasAttribute('dir')).toBe(false);
  });

  it('adds none of them to the paragraph style render when text.language is off', () => {
    // paraDom (render/paraStyle.ts) always draws a paragraph's stored direction and language, as the editor does.
    // The option adds the dir attribute, the physical side, and the hyphens; without it none of those appear.
    const into = document.createElement('div');
    renderStatic(doc(), into);
    const [a, b, c] = [...into.querySelectorAll('p')];
    expect(into.querySelector('[dir]')).toBeNull();
    expect(a.style.textAlign).toBe('start');
    expect(a.getAttribute('style')).not.toContain('hyphens');
    expect(b.getAttribute('style')).not.toContain('hyphens: auto');
    expect(c.hasAttribute('style')).toBe(false);
    expect(c.hasAttribute('lang')).toBe(false);
  });
});
