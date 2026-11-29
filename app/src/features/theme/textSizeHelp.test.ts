// The text size help tells the truth about the keys inside a page (walk 12, T1-E03-9): there Ctrl+= and Ctrl+-
// are subscript and strikethrough, so they do not change the text size "from anywhere".
import { describe, expect, it } from 'vitest';
import { theme } from '../../strings/en/theme';

describe('text size help', () => {
  it('does not promise the keys work from anywhere, and says where they do not', () => {
    const help = theme.appearance.textSize.help;
    expect(help).not.toMatch(/from anywhere/i);
    expect(help).toMatch(/page text/i);
  });
});
