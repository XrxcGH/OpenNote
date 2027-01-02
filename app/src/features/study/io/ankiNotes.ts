// Anki notes as cards (Study tools). The shell reads the package and hands over each note's fields as Anki wrote
// them, with HTML in them, and the pictures as data addresses. This turns them into cards of this app's kinds.
import { markupText } from '../../../core/markupText';
import { fromAnkiCloze } from '../deck/cloze';
import type { Skipped } from '../deck/exchange';
import { newId } from '../deck/library';
import type { Card } from '../deck/types';

export interface AnkiNote {
  fields: string[];
}

export interface AnkiRead {
  name: string;
  notes: AnkiNote[];
  /** Pictures by the file name the notes use, as data addresses. */
  media: Record<string, string>;
}

/** Plain text for a field's HTML, with line breaks kept. */
export function htmlToText(html: string): string {
  return markupText(html, { lines: true })
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The pictures a field names, found in the package's media. */
export function picturesOf(html: string, media: Readonly<Record<string, string>>): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/<img[^>]+src\s*=\s*["']([^"']+)["']/gi)) {
    let name = match[1];
    try {
      name = decodeURIComponent(name);
    } catch {
      // A name such as "50%.png" is not an encoded address, so it is used as written.
    }
    const src = media[name];
    if (src) found.push(src);
  }
  return found;
}

export function notesToCards(read: AnkiRead): {
  cards: Card[];
  skipped: Skipped[];
  media: number;
  /** The back an earlier version made of each card, from the second field alone, by card id. */
  olderBacks: Map<string, string>;
} {
  const olderBacks = new Map<string, string>();
  const cards: Card[] = [];
  const skipped: Skipped[] = [];
  let pictures = 0;
  read.notes.forEach((note, index) => {
    const [first = '', ...others] = note.fields;
    const cloze = /\{\{c\d+::/.test(first);
    const front = htmlToText(cloze ? fromAnkiCloze(first) : first);
    // A note can have any number of fields, such as an example or a hint. Those after the first are the answer's side.
    const back = others.map(htmlToText).filter(Boolean).join('\n\n');
    const images = {
      front: picturesOf(first, read.media),
      back: others.flatMap((field) => picturesOf(field, read.media)),
    };
    pictures += images.front.length + images.back.length;
    if (!front && images.front.length === 0) return void skipped.push({ line: index + 1, reason: 'empty' });
    if (!cloze && !back && images.back.length === 0) return void skipped.push({ line: index + 1, reason: 'noAnswer' });
    const id = newId('c');
    olderBacks.set(id, htmlToText(others[0] ?? ''));
    cards.push({
      id,
      kind: cloze ? 'cloze' : 'basic',
      front,
      back,
      origin: 'import',
      ...(images.front.length + images.back.length > 0 ? { images } : {}),
    });
  });
  return { cards, skipped, media: pictures, olderBacks };
}
