// @vitest-environment jsdom
// Event handler attributes leave pasted HTML before any parser sees it (walk 12 T2-E04-1).
import { describe, expect, it } from 'vitest';
import { dropEventHandlers } from './eventHandlers';

describe('dropEventHandlers', () => {
  it('drops every on attribute, quoted, unquoted, bare and after a slash', () => {
    expect(dropEventHandlers('<p onclick="a()">x</p>')).toBe('<p>x</p>');
    expect(dropEventHandlers("<b class=k ONMOUSEOVER='a()' id=z>x</b>")).toBe('<b class=k id=z>x</b>');
    expect(dropEventHandlers('<img src=x onerror=a()>')).toBe('<img src=x>');
    expect(dropEventHandlers('<img/onerror=a() src="x">')).toBe('<img src="x">');
    expect(dropEventHandlers('<img src="x"onerror="a()">')).toBe('<img src="x">');
    expect(dropEventHandlers('<input onfocus autofocus>')).toBe('<input autofocus>');
    expect(dropEventHandlers('<svg><image href="x" onload="a()"/></svg>')).toBe('<svg><image href="x"/></svg>');
  });

  it('keeps text, comments and values that only look like attributes', () => {
    const kept = [
      '<p title="a onclick=b">one on two</p>',
      '<!-- <p onclick="a()"> -->',
      '<p>1 < 2 onclick=3</p>',
      '<style>p[onclick] { margin: 0 }</style>',
      '<p data-on="1" name="on">x</p>',
    ];
    for (const html of kept) expect(dropEventHandlers(html)).toBe(html);
  });

  it('leaves the parsed document with no handler at all', () => {
    const html =
      '<p onclick="a()">One <b onmouseover="a()">two</b></p><img src="x" onerror="a()"><a href="#" onfocus=a()>l</a>';
    const doc = new DOMParser().parseFromString(dropEventHandlers(html), 'text/html');
    const names = [...doc.querySelectorAll('*')].flatMap((element) => element.getAttributeNames());
    expect(names.filter((name) => name.startsWith('on'))).toEqual([]);
    expect(doc.body.textContent).toBe('One twol');
  });
});
