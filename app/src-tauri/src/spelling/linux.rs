//! Spell check on Linux through the `hunspell` program and the dictionaries installed for it (or for LibreOffice's
//! `myspell` folder). Each check is one run of `hunspell -d <language> -a`, which reads text on stdin and answers in
//! ispell's pipe format. This file holds the parts that need no Linux: reading that format, finding the words it
//! flagged in the text, and listing dictionaries. Ranges are UTF-16 units, which equal JavaScript string indices.

use std::{path::Path, process::Command, time::Duration};

use super::SpellError;
use crate::child_process::{output_within, output_within_given};

/// One run of `hunspell`: a paragraph's check, a word's suggestions, or the version. A run that passes it is
/// stopped, so a hung `hunspell` can't hold the spelling call: the text gets no flags and the reason is logged.
pub const CHECK_LIMIT: Duration = Duration::from_secs(5);

/// Where Linux distributions put Hunspell dictionaries.
pub const DICTIONARY_FOLDERS: [&str; 4] = [
    "/usr/share/hunspell",
    "/usr/share/myspell",
    "/usr/share/myspell/dicts",
    "/usr/local/share/hunspell",
];

/// The language tags with a dictionary (`en_US.dic` is `en-US`) in `folder`, sorted.
pub fn dictionaries_in(folder: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut tags: Vec<String> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let stem = name.strip_suffix(".dic")?;
            (!stem.is_empty() && entry.path().with_extension("aff").exists()).then(|| stem.replace('_', "-"))
        })
        .collect();
    tags.sort();
    tags.dedup();
    tags
}

/// Whether the `hunspell` program runs. Without it every check would return nothing and every word would pass, so
/// no language is offered.
pub fn available() -> bool {
    output_within(Command::new("hunspell").arg("--version"), CHECK_LIMIT).is_ok()
}

/// The folders that have dictionaries, as a `DICPATH` value: Hunspell's own search path leaves out
/// `/usr/local/share/hunspell` and LibreOffice's `myspell` folders.
pub fn dicpath() -> String {
    DICTIONARY_FOLDERS
        .iter()
        .filter(|folder| !dictionaries_in(Path::new(folder)).is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(":")
}

/// Every installed dictionary tag, or none when Hunspell isn't installed.
pub fn installed() -> Vec<String> {
    if !available() {
        return Vec::new();
    }
    let mut all: Vec<String> = DICTIONARY_FOLDERS
        .iter()
        .flat_map(|folder| dictionaries_in(Path::new(folder)))
        .collect();
    all.sort();
    all.dedup();
    all
}

/// The word Hunspell flagged on one answer line, with its suggestions: `& word count offset: a, b` or
/// `? word 0 offset: a`, and `# word offset` when it has no suggestions.
pub fn flagged(line: &str) -> Option<(String, Vec<String>)> {
    let (kind, rest) = line.split_once(' ')?;
    match kind {
        "&" | "?" => {
            let (head, suggestions) = rest.split_once(": ").unwrap_or((rest, ""));
            let word = head.split(' ').next()?.to_owned();
            let suggestions = suggestions
                .split(", ")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            Some((word, suggestions))
        }
        "#" => Some((rest.split(' ').next()?.to_owned(), Vec::new())),
        _ => None,
    }
}

/// Whether a character belongs inside a word for Hunspell.
fn word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '\'' || c == '\u{2019}' || c == '-'
}

/// The first place at or after `from` where `word` stands as a whole word: not inside a longer one, so `ther` is
/// not found in `other`.
fn find_word(text: &str, from: usize, word: &str) -> Option<usize> {
    let mut at = from;
    while let Some(found) = text[at..].find(word) {
        let start = at + found;
        let end = start + word.len();
        let before = text[..start].chars().next_back().is_none_or(|c| !word_char(c));
        let after = text[end..].chars().next().is_none_or(|c| !word_char(c));
        if before && after {
            return Some(start);
        }
        at = start + text[start..].chars().next().map_or(1, char::len_utf8);
    }
    None
}

/// The errors in `text` from Hunspell's answer to it. The flagged words come back in order, so each is looked for
/// as a whole word after the last one found; that gives UTF-16 units however Hunspell counts its own offsets.
pub fn errors_in(text: &str, answer: &str) -> Vec<SpellError> {
    let mut errors = Vec::new();
    let (mut byte_cursor, mut unit_cursor) = (0usize, 0u32);
    for (word, _) in answer.lines().filter_map(flagged) {
        let Some(start) = find_word(text, byte_cursor, &word) else {
            continue;
        };
        unit_cursor += text[byte_cursor..start].encode_utf16().count() as u32;
        let length = word.encode_utf16().count() as u32;
        errors.push(SpellError {
            start: unit_cursor,
            length,
        });
        unit_cursor += length;
        byte_cursor = start + word.len();
    }
    errors
}

/// The input for `hunspell -a`: every line starts with `^`, so a word like `*` or `@x` is text, not a command.
pub fn pipe_input(text: &str) -> String {
    text.lines().map(|line| format!("^{line}\n")).collect()
}

/// Runs `hunspell -a` for a language and returns its answer, or `None` when the program is missing, fails, or
/// runs past `CHECK_LIMIT`.
pub fn run(tag: &str, text: &str) -> Option<String> {
    let mut hunspell = Command::new("hunspell");
    hunspell
        .args(["-d", &tag.replace('-', "_"), "-i", "utf-8", "-a"])
        .env("DICPATH", dicpath());
    answer_within(&mut hunspell, text, CHECK_LIMIT)
}

/// What `program` answers to `text` in the pipe format within `limit`, or `None`, with the reason logged.
fn answer_within(program: &mut Command, text: &str, limit: Duration) -> Option<String> {
    match output_within_given(program, pipe_input(text).as_bytes(), limit) {
        Ok(answer) => Some(answer),
        Err(failure) => {
            log::warn!("Spell check gave no answer: {failure}");
            None
        }
    }
}

pub fn check(tag: &str, text: &str) -> Vec<SpellError> {
    run(tag, text)
        .map(|answer| errors_in(text, &answer))
        .unwrap_or_default()
}

pub fn suggest(tag: &str, word: &str) -> Vec<String> {
    let Some(answer) = run(tag, word) else {
        return Vec::new();
    };
    answer
        .lines()
        .find_map(flagged)
        .map(|(_, list)| list)
        .unwrap_or_default()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    const ANSWER: &str = "@(#) International Ispell Version 3.2.06 (but really Hunspell 1.7.0)\n\
        *\n& teh 3 4: the, tech, tea\n*\n\n# qzx 12\n\n";

    #[test]
    fn reads_suggestions_and_words_without_any() {
        let words: Vec<_> = ANSWER.lines().filter_map(flagged).collect();
        assert_eq!(
            words[0],
            ("teh".to_owned(), vec!["the".into(), "tech".into(), "tea".into()])
        );
        assert_eq!(words[1], ("qzx".to_owned(), Vec::new()));
        assert_eq!(words.len(), 2);
    }

    #[test]
    fn finds_each_flagged_word_in_utf16_units() {
        // The emoji is two UTF-16 units, and "e acute" one, so byte offsets would be wrong.
        let text = "Caf\u{e9} \u{1F600} teh and qzx";
        let errors = errors_in(text, ANSWER);
        let units: Vec<u16> = text.encode_utf16().collect();
        let word = |e: &SpellError| String::from_utf16_lossy(&units[e.start as usize..(e.start + e.length) as usize]);
        assert_eq!(errors.iter().map(word).collect::<Vec<_>>(), ["teh", "qzx"]);
    }

    #[test]
    fn a_repeated_misspelling_is_found_at_each_place() {
        let answer = "& teh 1 0: the\n& teh 1 4: the\n";
        assert_eq!(
            errors_in("teh teh", answer),
            vec![SpellError { start: 0, length: 3 }, SpellError { start: 4, length: 3 }]
        );
    }

    #[test]
    fn a_misspelling_inside_an_earlier_word_is_not_the_one_marked() {
        let at = |text: &str, answer: &str| errors_in(text, answer);
        assert_eq!(
            at("other ther", "& ther 1 0: there\n"),
            vec![SpellError { start: 6, length: 4 }]
        );
        assert_eq!(
            at("that tha", "& tha 1 0: the\n"),
            vec![SpellError { start: 5, length: 3 }]
        );
        assert_eq!(
            at("stehen teh", "& teh 1 0: the\n"),
            vec![SpellError { start: 7, length: 3 }]
        );
        assert_eq!(
            at("don't dont", "& dont 1 0: don't\n"),
            vec![SpellError { start: 6, length: 4 }]
        );
    }

    /// Runs the real `hunspell` with an English dictionary. CI installs both and sets OPENNOTE_REQUIRE_NATIVE_TOOLS,
    /// so a missing tool fails there; on a machine without them the test is skipped.
    #[cfg(target_os = "linux")]
    #[test]
    fn real_hunspell_marks_the_right_word() {
        if !installed().iter().any(|tag| tag == "en-US") {
            assert!(
                std::env::var_os("OPENNOTE_REQUIRE_NATIVE_TOOLS").is_none(),
                "hunspell with the en_US dictionary is required here"
            );
            return;
        }
        assert_eq!(check("en-US", "other ther"), vec![SpellError { start: 6, length: 4 }]);
        assert_eq!(check("en-US", "the cat teh"), vec![SpellError { start: 8, length: 3 }]);
        assert!(check("en-US", "the cat").is_empty());
        assert!(suggest("en-US", "teh").iter().any(|word| word == "the"));
    }

    #[test]
    fn every_input_line_is_text_not_a_command() {
        assert_eq!(pipe_input("one\n*two"), "^one\n^*two\n");
    }

    #[test]
    fn lists_dictionaries_that_have_an_affix_file() {
        let folder = tempfile::tempdir().unwrap();
        for name in [
            "en_US.dic",
            "en_US.aff",
            "de_DE.dic",
            "de_DE.aff",
            "fr.dic",
            "notes.txt",
        ] {
            std::fs::write(folder.path().join(name), "").unwrap();
        }
        assert_eq!(dictionaries_in(folder.path()), ["de-DE", "en-US"]);
    }

    /// A program that stands for a `hunspell` that never answers: it doesn't read its input and runs for about 30
    /// seconds. The check gives no answer at the limit instead of waiting for it.
    #[test]
    fn a_hunspell_that_never_answers_is_stopped_at_the_limit() {
        let mut hung = if cfg!(windows) {
            let mut command = Command::new("ping");
            command.args(["-n", "30", "127.0.0.1"]);
            command
        } else {
            let mut command = Command::new("sleep");
            command.arg("30");
            command
        };
        let started = std::time::Instant::now();
        assert_eq!(
            answer_within(&mut hung, &"teh ".repeat(50_000), Duration::from_millis(300)),
            None
        );
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the check waited for the program"
        );
    }

    /// The text reaches the program on stdin in the pipe format, and its answer comes back.
    #[test]
    fn the_text_is_given_in_the_pipe_format() {
        let mut echo = if cfg!(windows) {
            let mut command = Command::new("findstr");
            command.arg("^");
            command
        } else {
            Command::new("cat")
        };
        let answer = answer_within(&mut echo, "one\n*two", Duration::from_secs(20)).unwrap();
        assert_eq!(answer.lines().collect::<Vec<_>>(), ["^one", "^*two"]);
    }
}
