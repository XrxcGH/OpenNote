//! The characters that Word's `w:sym` shows (ECMA-376 Part 1, 17.3.3.30): a font and a code in it. Symbol fonts
//! number their own pictures, so each code is looked up, and a code of any other font is the character itself.

use crate::import::xmltree::Element;

/// The character of a `w:sym`, or `None` when the font's picture at that code has no known character.
pub(super) fn character(e: &Element) -> Option<char> {
    let code = u32::from_str_radix(e.attr("w:char")?.trim(), 16).ok()?;
    let font = e.attr("w:font").unwrap_or("").to_lowercase();
    // Symbol fonts sit in the private use area from F000, and some writers leave that out.
    let place = || u8::try_from(code.checked_sub(0xF000).unwrap_or(code)).ok();
    match font.as_str() {
        "symbol" => greek_and_math(place()?),
        "wingdings" => wingding(place()?),
        // Forms tick their boxes with this font.
        "wingdings 2" => match place()? {
            0x4F => Some('✗'),
            0x50 => Some('✓'),
            0x52 => Some('☑'),
            0x54 => Some('☒'),
            0xA3 => Some('□'),
            _ => None,
        },
        _ => char::from_u32(code).filter(|c| !c.is_control() && !('\u{e000}'..='\u{f8ff}').contains(c)),
    }
}

/// The Symbol font: Greek letters in the places of Latin ones, and math signs.
fn greek_and_math(place: u8) -> Option<char> {
    const LETTERS: &str = "ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_‾αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}∼";
    const SIGNS: &str = "ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓°±″≥×∝∂•÷≠≡≈…⏐⎯↵ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊⟨®©™∑";
    match place {
        0x22 => Some('∀'),
        0x24 => Some('∃'),
        0x27 => Some('∋'),
        0x2D => Some('−'),
        0x40 => Some('≅'),
        0x20..=0x3F => Some(char::from(place)),
        0x41..=0x7E => LETTERS.chars().nth(usize::from(place - 0x41)),
        0xA1..=0xE5 => SIGNS.chars().nth(usize::from(place - 0xA1)),
        0xF1 => Some('⟩'),
        0xF2 => Some('∫'),
        _ => None,
    }
}

/// The Wingdings pictures that people use in text: Word's own arrows and faces, check marks, and bullets.
fn wingding(place: u8) -> Option<char> {
    Some(match place {
        0x20 => ' ',
        0x28 => '☎',
        0x2A => '✉',
        0x45 => '☜',
        0x46 => '☞',
        0x47 => '☝',
        0x48 => '☟',
        0x4A => '☺',
        0x4B => '😐',
        0x4C => '☹',
        0x6C => '●',
        0x6E => '■',
        0x6F | 0xA8 => '□',
        0x75 => '◆',
        0x76 => '❖',
        0x9F => '•',
        0xA7 => '▪',
        0xD8 => '➢',
        0xDF => '←',
        0xE0 => '→',
        0xE1 => '↑',
        0xE2 => '↓',
        0xE8 => '➔',
        0xEF => '⇦',
        0xF0 => '⇨',
        0xF3 => '⇔',
        0xFB => '✗',
        0xFC => '✓',
        0xFD => '☒',
        0xFE => '☑',
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tables_of_the_symbol_font_are_in_step_with_its_codes() {
        for (place, want) in [
            (0x41, 'Α'),
            (0x5A, 'Ζ'),
            (0x61, 'α'),
            (0x6D, 'μ'),
            (0x70, 'π'),
            (0x7E, '∼'),
            (0xA3, '≤'),
            (0xAE, '→'),
            (0xB1, '±'),
            (0xB9, '≠'),
            (0xC6, '∅'),
            (0xD1, '∇'),
            (0xDE, '⇒'),
            (0xE5, '∑'),
        ] {
            assert_eq!(greek_and_math(place), Some(want), "{place:x}");
        }
    }
}
