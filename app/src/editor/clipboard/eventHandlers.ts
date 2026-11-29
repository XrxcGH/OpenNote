// Event handler attributes taken out of HTML text before any parser sees it (walk 12 T2-E04-1). Paste, drop and
// the editor's own clipboard parse all read HTML from outside the app.

// Elements whose content is text up to their own end tag: a `<` inside them starts no tag.
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);
const SPACE = /[\t\n\f\r ]/;

/**
 * The HTML without its `on…` attributes. Even an inert document checks an event handler attribute against the
 * page's Content Security Policy as it parses it, so pasted handlers must not reach any parser (walk 12 T2-E04-1).
 * This follows the HTML tokenizer's tag and attribute rules, so text that only looks like an attribute stays.
 */
export function dropEventHandlers(html: string): string {
  if (!/[\s"'/]on/i.test(html)) return html;
  let out = '';
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open === -1) break;
    out += html.slice(at, open);
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      const stop = end === -1 ? html.length : end + 3;
      out += html.slice(open, stop);
      at = stop;
      continue;
    }
    if (!/[a-zA-Z]/.test(html[open + 1] ?? '')) {
      out += '<';
      at = open + 1;
      continue;
    }
    const tag = readTag(html, open);
    out += tag.text;
    at = tag.end;
    if (RAW_TEXT.has(tag.name)) {
      const close = html.toLowerCase().indexOf(`</${tag.name}`, at);
      const stop = close === -1 ? html.length : close;
      out += html.slice(at, stop);
      at = stop;
    }
  }
  return out + html.slice(at);
}

/** One start tag from `<` at `open`: its lower-case name, its text without `on…` attributes, and where it ends. */
function readTag(html: string, open: number): { name: string; text: string; end: number } {
  let at = open + 1;
  while (at < html.length && !SPACE.test(html[at]) && html[at] !== '/' && html[at] !== '>') at++;
  const name = html.slice(open + 1, at).toLowerCase();
  let text = html.slice(open, at);
  while (at < html.length && html[at] !== '>') {
    const start = at;
    while (at < html.length && (SPACE.test(html[at]) || html[at] === '/')) at++;
    const nameStart = at;
    // An `=` at the start of a name is part of it, as the tokenizer reads it.
    if (html[at] === '=') at++;
    while (at < html.length && !SPACE.test(html[at]) && !'/>='.includes(html[at])) at++;
    const attribute = html.slice(nameStart, at).toLowerCase();
    let after = at;
    while (after < html.length && SPACE.test(html[after])) after++;
    if (html[after] === '=') {
      at = after + 1;
      while (at < html.length && SPACE.test(html[at])) at++;
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, at + 1);
        at = close === -1 ? html.length : close + 1;
      } else {
        while (at < html.length && !SPACE.test(html[at]) && html[at] !== '>') at++;
      }
    }
    const piece = html.slice(start, at);
    if (!attribute.startsWith('on')) text += piece;
  }
  if (at < html.length) text += '>';
  return { name, text, end: Math.min(at + 1, html.length) };
}
