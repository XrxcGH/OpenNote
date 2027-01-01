// @vitest-environment jsdom
// Anki notes as cards: HTML becomes text, pictures are matched by name, and clozes become blanks.
import { describe, expect, it } from 'vitest';
import { planImport } from '../deck/exchange';
import { htmlToText, notesToCards, picturesOf } from './ankiNotes';

describe('Anki notes', () => {
  it('turns HTML into text', () => {
    expect(htmlToText('a&nbsp;b<br>c &amp; d<br><div>e</div><img src="x.png">')).toBe('a b\nc & d\ne');
    expect(htmlToText('&#233;&lt;')).toBe('é<');
  });
  it('reads hostile fields as the text a browser shows, with no script or comment in it', () => {
    expect(htmlToText('<script>alert(1)</script>Paris<!-- <b>secret</b> -->')).toBe('Paris');
    expect(htmlToText('<scr<script>ipt>alert(1)</script>')).toBe('ipt>alert(1)');
    expect(htmlToText('&lt;b&gt;bold&lt;/b&gt; \\frac{1}{2}')).toBe('<b>bold</b> \\frac{1}{2}');
    expect(htmlToText('<p>one</p><p>two</p>')).toBe('one\ntwo');
  });
  it('finds pictures by file name', () => {
    expect(
      picturesOf('<img src="a%20b.png"><img src="none.png">', { 'a b.png': 'data:image/png;base64,AA==' }),
    ).toEqual(['data:image/png;base64,AA==']);
  });
  it('uses a picture name that cannot be decoded as it is written', () => {
    const media = { '50%.png': 'data:1', 'caf%E9.jpg': 'data:2' };
    expect(picturesOf('<img src="50%.png"><img src="caf%E9.jpg">', media)).toEqual(['data:1', 'data:2']);
  });
  it('knows a card that an earlier version imported from the second field alone', () => {
    const read = { name: 'x', media: {}, notes: [{ fields: ['hund', 'dog', 'der Hund'] }] };
    const { cards, olderBacks } = notesToCards(read);
    const before = [{ ...cards[0], id: 'old', back: 'dog' }];
    expect(planImport(cards, before, olderBacks).duplicates).toHaveLength(1);
    // Without an older deck it is new, and so is a second note that differs only after the second field.
    const twice = notesToCards({ ...read, notes: [{ fields: ['a', 'b'] }, { fields: ['a', 'b', 'c'] }] });
    expect(planImport(twice.cards, [], twice.olderBacks).fresh).toHaveLength(2);
  });
  it('keeps the fields after the second on the back, with their pictures', () => {
    const media = { 'p.png': 'data:image/png;base64,AA==' };
    const fields = ['hund', '<b>dog</b>', '', 'der Hund bellt', 'masculine<img src="p.png">[sound:hund.mp3]'];
    const { cards, media: count } = notesToCards({ name: 'German', media, notes: [{ fields }] });
    expect(cards[0]).toMatchObject({ front: 'hund', back: 'dog\n\nder Hund bellt\n\nmasculine[sound:hund.mp3]' });
    expect(cards[0]?.images?.back).toEqual(['data:image/png;base64,AA==']);
    expect(count).toBe(1);
    // A note whose answer is in a later field is not one without an answer.
    expect(notesToCards({ name: 'x', media, notes: [{ fields: ['a', '', 'b'] }] }).cards[0]?.back).toBe('b');
  });
  it('makes basic and cloze cards and counts what it skips', () => {
    const read = {
      name: 'Deck',
      media: { 'p.png': 'data:image/png;base64,AA==' },
      notes: [
        { fields: ['Capital?', 'Paris<br><img src="p.png">'] },
        { fields: ['{{c1::Paris}} is in {{c2::France}}', ''] },
        { fields: ['', 'orphan'] },
        { fields: ['no answer', ''] },
      ],
    };
    const { cards, skipped, media } = notesToCards(read);
    expect(cards.map((card) => card.kind)).toEqual(['basic', 'cloze']);
    expect(cards[0].images?.back).toEqual(['data:image/png;base64,AA==']);
    expect(cards[1].front).toBe('{{Paris}} is in {{France}}');
    expect(skipped).toEqual([
      { line: 3, reason: 'empty' },
      { line: 4, reason: 'noAnswer' },
    ]);
    expect(media).toBe(1);
  });
});
