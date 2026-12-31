// What a page opened from a file may write back into it. Loaded when first needed: it brings the Markdown reader and
// writer.
import { createMarkdownCache, escapeParagraphText, parseTextBlock, serializeTextBlock } from '../../editor/markdown';

/** The writer's form of a page's Markdown. */
const written = (markdown: string) => serializeTextBlock(parseTextBlock(markdown), createMarkdownCache());

/**
 * The text a page's Markdown stands for in its file, with LF line endings. A .txt file holds plain lines: a line break
 * and a new paragraph each start a line. A list or other block typed into its page keeps its Markdown.
 */
export function bodyOf(markdown: string, isMarkdown: boolean): string {
  if (isMarkdown) return markdown;
  const cache = createMarkdownCache();
  const lines: string[] = [];
  parseTextBlock(markdown).forEach((block) => {
    if (block.type.name !== 'paragraph') return void lines.push(serializeTextBlock(block, cache));
    let line = '';
    block.forEach((child, at) => {
      if (child.isText) line += child.text;
      else if (child.type.name === 'hardBreak') line += '\n';
      // Math and pictures typed into the page have no plain form, so they are written as Markdown.
      else line += serializeTextBlock(block.copy(block.content.cut(at, at + child.nodeSize)), cache);
    });
    lines.push(line);
  });
  return lines.join('\n');
}

/**
 * A file's text as a page holds it, and how to write it back. `exact` is false when writing the unchanged page would
 * not give the file again (line endings and final newlines set aside), so the file must never be written.
 */
export function readFileText(file: { text: string; markdown: boolean; plain?: boolean }) {
  const eol = file.text.includes('\r\n') ? '\r\n' : '\n';
  const unix = file.text.replace(/\r\n/g, '\n');
  const body = unix.replace(/\n+$/, '');
  const markdown = file.markdown ? body : escapeParagraphText(body);
  const exact =
    // A byte order mark or another encoding would be lost in writing.
    file.plain !== false &&
    (eol === '\n' || !/(^|[^\r])\n/.test(file.text)) &&
    bodyOf(written(markdown), file.markdown) === body;
  return { markdown, body, eol, trail: unix.length - body.length, exact };
}

export const fileText = (body: string, eol: string, trail: number) => body.replace(/\n/g, eol) + eol.repeat(trail);

export async function hashOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
