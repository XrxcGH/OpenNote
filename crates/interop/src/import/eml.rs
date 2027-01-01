// checks-disable-file modifiability: convert_message reads one message top to bottom; split it when it grows again
//! Importing email files (`.eml`): one page for each message.
//!
//! The page is titled with the subject. A table at the top holds From, To, Cc, and Date, then comes the body. The
//! body is the message's HTML part with its inline pictures, else its plain text. Attached files follow as file
//! blocks, and attached pictures as images. Nothing is fetched from the web: a picture the message links to
//! stays a link.

use std::cell::RefCell;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

use super::enml::EnmlStats;
use super::files::{import_files, Converted, ConvertedPage, FileConverter};
use super::folder::describe_encoding;
use super::html::describe;
use super::html_note;
use super::links::read_data_image;
use super::mht::{part_text, place_images, Resources};
use super::mime::{self, Container, Part};
use crate::assets::{is_image, mime_from_extension};
use crate::dates::parse_date;
use crate::doc::{plain_text, visit_inlines, Block, Inline, Marks};
use crate::error::{InteropError, Result};
use crate::page_builder::PageBuilder;
use crate::report::{PageReport, Report};
use crate::sink::{ImportEnv, ImportSink};

/// The largest message that is read into memory.
const MAX_BYTES: u64 = 256 << 20;

/// Imports an email file, or a folder of them, into a new notebook. Each file becomes a section.
pub fn import_eml(path: &Path, env: &ImportEnv<'_>, sink: &mut dyn ImportSink) -> Result<Report> {
    import_files(path, &EmlConverter, env, sink)
}

struct EmlConverter;

impl FileConverter for EmlConverter {
    fn label(&self) -> &'static str {
        "Email files"
    }

    fn extensions(&self) -> &'static [&'static str] {
        &["eml"]
    }

    fn convert(&self, path: &Path, env: &ImportEnv<'_>) -> Result<Converted> {
        let size = fs::metadata(path).map_err(|e| InteropError::io(path, e))?.len();
        if size > MAX_BYTES {
            return Err(InteropError::TooBig(path.display().to_string()));
        }
        let bytes = fs::read(path).map_err(|e| InteropError::io(path, e))?;
        let stem = path
            .file_stem()
            .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
        convert_message(&bytes, &stem, env)
    }
}

/// Whether a part is text to show: HTML or plain text, with no name and not marked as an attachment.
fn is_text(part: &Part) -> bool {
    let shown = matches!(part.content_type.as_str(), "text/html" | "text/plain");
    shown && part.file_name.is_none() && !part.attached
}

/// Whether a part that is not on the page as text only repeats text that is. An invitation does not: it holds a date.
fn is_other_version(part: &Part) -> bool {
    let odd = part.content_type.starts_with("text/") && part.content_type != "text/calendar";
    is_text(part) || (odd && part.file_name.is_none() && !part.attached && !part.versions.is_empty())
}

/// The parts that hold the text, in order. Where a message holds the same content in several versions, the one with
/// HTML is used, else the first with plain text.
fn text_parts(message: &mime::Message) -> Vec<&Part> {
    let texts: Vec<&Part> = message.parts.iter().filter(|p| is_text(p)).collect();
    let mut chosen: HashMap<Container, usize> = HashMap::new();
    for kind in ["text/html", "text/plain"] {
        for (container, version) in texts
            .iter()
            .filter(|p| p.content_type == kind)
            .flat_map(|p| &p.versions)
        {
            chosen.entry(*container).or_insert(*version);
        }
    }
    let is_chosen = |p: &&Part| p.versions.iter().all(|(c, version)| chosen.get(c) == Some(version));
    let found: Vec<&Part> = texts.into_iter().filter(is_chosen).collect();
    if !found.is_empty() {
        return found;
    }
    let mut other = message.parts.iter();
    let other = other.find(|p| p.file_name.is_none() && p.content_type.starts_with("text/"));
    other.into_iter().collect()
}

/// The text of the blocks without any white space, to compare two forms of one message.
fn words(blocks: &[Block]) -> String {
    let mut out = String::new();
    visit_inlines(blocks, &mut |inlines| out.push_str(&plain_text(inlines)));
    out.retain(|c| !c.is_whitespace());
    out
}

/// The blocks of one text part. `used` collects the parts whose pictures the text shows.
fn text_blocks<'m>(
    resources: &Resources<'m>,
    part: &'m Part,
    used: &RefCell<Vec<(String, &'m Part)>>,
    report: &mut PageReport,
) -> (Vec<Block>, Option<EnmlStats>) {
    let text = part_text(part);
    describe_encoding(&text, report);
    if part.content_type != "text/html" {
        return (plain_blocks(&text.text), None);
    }
    let image_dest = |src: &str| -> Option<String> {
        if read_data_image(src).is_some() {
            return Some(src.to_owned());
        }
        let part = resources.find(src)?;
        let key = format!("{:p}", part);
        let mut used = used.borrow_mut();
        if !used.iter().any(|(k, _)| *k == key) {
            used.push((key.clone(), part));
        }
        Some(format!("media:{key}"))
    };
    let note = html_note::read(&text.text, &image_dest, &HashMap::new());
    (note.blocks, Some(note.stats))
}

fn convert_message(bytes: &[u8], name: &str, env: &ImportEnv<'_>) -> Result<Converted> {
    let message = mime::parse(bytes);
    let texts = text_parts(&message);
    let now = env.clock.now();
    let title = message
        .subject
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| name.to_owned());
    let created = message.date.as_deref().and_then(parse_date).unwrap_or(now);
    let mut report = PageReport {
        title: title.clone(),
        source: name.to_owned(),
        entries: Vec::new(),
    };
    let mut blocks = vec![header_table(&message)];
    let used: RefCell<Vec<(String, &Part)>> = RefCell::new(Vec::new());
    let mut stats = Vec::new();
    // One index of the pictures serves every HTML part. It leaves out no part: a text part is never a picture.
    let resources = Resources::new(&message.parts, &Part::default());
    let read: Vec<_> = texts
        .iter()
        .map(|part| {
            let mut notes = PageReport::default();
            let (text, found) = text_blocks(&resources, part, &used, &mut notes);
            (part.content_type == "text/html", words(&text), text, found, notes)
        })
        .collect();
    let html: Vec<Option<String>> = read.iter().map(|r| r.0.then(|| r.1.clone())).collect();
    for (at, (is_html, said, text, found, notes)) in read.into_iter().enumerate() {
        // A plain part that says what the HTML part beside it says is a copy of it.
        let beside = [at.checked_sub(1), Some(at + 1)];
        let copy = beside
            .into_iter()
            .flatten()
            .any(|n| html.get(n) == Some(&Some(said.clone())));
        if is_html || !copy {
            blocks.extend(text);
            stats.extend(found);
            report.entries.extend(notes.entries);
        }
    }
    if texts.is_empty() {
        report.skipped("message text", "The message has no text part.");
    }
    let mut builder = PageBuilder::new(env, &title, created, created);
    let used_parts = used.borrow().clone();
    let (placed, lost) = place_images(&mut blocks, &mut builder, &used_parts);
    builder.push_blocks(blocks);
    // Attached files and pictures, except the pictures the body already shows.
    let shown: Vec<*const Part> = used_parts.iter().map(|(_, p)| *p as *const Part).collect();
    let (mut files, mut images, mut too_big) = (0usize, 0usize, 0usize);
    let mut total = 0usize;
    for part in &message.parts {
        let is_body = texts.iter().any(|t| std::ptr::eq(*t, part));
        let duplicate_text = is_other_version(part);
        if is_body || duplicate_text || shown.contains(&(part as *const Part)) || part.body.is_empty() {
            continue;
        }
        total = total.saturating_add(part.body.len());
        if total > MAX_BYTES as usize {
            too_big += 1;
            continue;
        }
        let file = part
            .file_name
            .clone()
            .unwrap_or_else(|| format!("attachment-{}", files + images + 1));
        let mime = if part.content_type.is_empty() || part.content_type == "application/octet-stream" {
            mime_from_extension(file.rsplit_once('.').map_or("", |(_, e)| e)).to_owned()
        } else {
            part.content_type.clone()
        };
        let id = builder.add_asset(&file, Some(&mime), part.body.clone());
        if is_image(&mime) {
            builder.push_image(id, file);
            images += 1;
        } else {
            builder.push_file(id);
            files += 1;
        }
    }
    report.came_over("subject, sender, recipients, and date");
    if !texts.is_empty() {
        report.came_over("message text");
    }
    report.came_over_count(placed, "inline picture", "inline pictures");
    report.came_over_count(images, "attached picture", "attached pictures");
    report.came_over_count(files, "attached file", "attached files");
    let missing = stats.iter().map(|s| s.missing_images).sum::<usize>();
    report.skipped_count(
        lost + missing,
        (
            "inline picture that is not in the message",
            "inline pictures that are not in the message",
        ),
        "The message refers to a picture that the file does not hold.",
    );
    report.simplified_count(
        message.parts.iter().filter(|p| p.damaged).count(),
        ("damaged part of the message", "damaged parts of the message"),
        "The part could be read only up to the damage.",
    );
    report.skipped_count(
        too_big,
        ("attachment past the size limit", "attachments past the size limit"),
        "Attachments together are limited to 256 MiB.",
    );
    stats.iter().for_each(|s| describe(s, &mut report));
    Ok(Converted {
        pages: vec![ConvertedPage {
            section: None,
            page: builder.finish()?,
            report,
        }],
        general: Vec::new(),
    })
}

/// A table of the headers that the message has, with bold names.
fn header_table(message: &mime::Message) -> Block {
    let bold = Marks {
        strong: true,
        ..Marks::none()
    };
    let rows: Vec<Vec<Vec<Inline>>> = [
        ("From", &message.from),
        ("To", &message.to),
        ("Cc", &message.cc),
        ("Date", &message.date),
    ]
    .into_iter()
    .filter_map(|(label, value)| {
        let value = value.as_deref()?.trim();
        (!value.is_empty()).then(|| vec![vec![Inline::marked(label, bold.clone())], vec![Inline::text(value)]])
    })
    .collect();
    Block::table(false, rows)
}

/// Plain text as paragraphs: a blank line starts a new one, and a line break inside one stays.
fn plain_blocks(text: &str) -> Vec<Block> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    normalized
        .split("\n\n")
        .filter(|p| !p.trim().is_empty())
        .map(|paragraph| {
            let mut inlines = Vec::new();
            for (n, line) in paragraph.trim_matches('\n').split('\n').enumerate() {
                if n > 0 {
                    inlines.push(Inline::HardBreak);
                }
                inlines.push(Inline::text(line.trim_end()));
            }
            Block::Paragraph(inlines)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TestEnv;

    const MAIL: &str = "From: =?UTF-8?Q?Ren=C3=A9e?= <renee@example.org>\r\n\
        To: me@example.org\r\n\
        Subject: Lab times\r\n\
        Date: Tue, 5 Mar 2024 10:00:00 +0000\r\n\
        MIME-Version: 1.0\r\n\
        Content-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n\
        --b1\r\n\
        Content-Type: text/plain; charset=utf-8\r\n\r\n\
        See you at nine.\r\nBring the notes.\r\n\r\nThanks\r\n\
        --b1\r\n\
        Content-Type: application/pdf; name=\"times.pdf\"\r\n\
        Content-Disposition: attachment; filename=\"times.pdf\"\r\n\
        Content-Transfer-Encoding: base64\r\n\r\n\
        JVBERi0xLjQK\r\n\
        --b1--\r\n";

    #[test]
    fn a_message_becomes_a_page_with_headers_text_and_attachments() {
        let world = TestEnv::new();
        let env = world.env();
        let done = convert_message(MAIL.as_bytes(), "mail", &env).expect("converts");
        let page = &done.pages[0].page.page;
        assert_eq!(page.title, "Lab times");
        let kinds: Vec<&'static str> = page
            .blocks
            .iter()
            .map(|b| match &b.data {
                opennote_core::model::BlockData::Table(_) => "table",
                opennote_core::model::BlockData::Text(_) => "text",
                opennote_core::model::BlockData::File(_) => "file",
                _ => "other",
            })
            .collect();
        assert_eq!(kinds, ["table", "text", "file"]);
        assert!(done.pages[0]
            .report
            .entries
            .iter()
            .any(|e| e.what.contains("attached file")));
    }

    /// A page made from a message, and what its report says.
    fn page_of(mail: &str) -> (opennote_core::model::Page, String) {
        let world = TestEnv::new();
        let env = world.env();
        let done = convert_message(mail.as_bytes(), "mail", &env).expect("converts");
        let made = done.pages.into_iter().next().expect("a page");
        let report: Vec<String> = made.report.entries.iter().map(|e| format!("{:?}", e)).collect();
        (made.page.page, report.join("\n"))
    }

    fn files(page: &opennote_core::model::Page) -> Vec<&str> {
        let mut names: Vec<&str> = page.assets.values().map(|a| a.name.as_str()).collect();
        names.sort_unstable();
        names
    }

    #[test]
    fn attachments_named_in_the_extended_form_come_over_with_their_names() {
        let (page, report) = page_of(
            "Content-Type: multipart/mixed; boundary=b1\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nHello\r\n\
             --b1\r\nContent-Type: text/csv\r\n\
             Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.csv\r\n\r\na,b\r\n\
             --b1\r\nContent-Type: text/plain\r\n\
             Content-Disposition: attachment; filename*0*=utf-8'en'long%20;\r\n filename*1=\"name.txt\"\r\n\r\nx\r\n--b1--\r\n",
        );
        assert_eq!(files(&page), ["long name.txt", "r\u{e9}sum\u{e9}.csv"], "{report}");
    }

    fn text_of(page: &opennote_core::model::Page) -> String {
        let texts = page.blocks.iter().filter_map(|b| match &b.data {
            opennote_core::model::BlockData::Text(t) => Some(t.markdown.to_string()),
            _ => None,
        });
        texts.collect::<Vec<_>>().join("\n")
    }

    /// Apple Mail cuts a message into text parts around each picture, inside the HTML half of an alternative.
    #[test]
    fn every_text_part_of_a_message_comes_over_once() {
        let html = |text: &str| format!("Content-Type: text/html\r\n\r\n<p>{text}</p>\r\n");
        let mail = format!(
            "Content-Type: multipart/mixed; boundary=m\r\n\r\n\
             --m\r\nContent-Type: multipart/alternative; boundary=a\r\n\r\n\
             --a\r\nContent-Type: text/plain\r\n\r\nBefore plain\r\n\
             --a\r\nContent-Type: multipart/mixed; boundary=i\r\n\r\n\
             --i\r\n{}--i\r\nContent-Type: application/pdf; name=a.pdf\r\n\r\nPDF\r\n--i\r\n{}--i--\r\n--a--\r\n\
             --m\r\nContent-Type: text/plain\r\n\r\nList footer\r\n\
             --m\r\nContent-Type: text/calendar\r\n\r\nBEGIN:VCALENDAR\r\n--m--\r\n",
            html("Before"),
            html("After the file")
        );
        let (page, report) = page_of(&mail);
        let text = text_of(&page);
        assert_eq!(text.matches("Before").count(), 1, "{text}");
        assert!(
            text.contains("After the file") && text.contains("List footer"),
            "{text}"
        );
        assert_eq!(files(&page), ["a.pdf", "attachment-2"], "{report}");
    }

    #[test]
    fn a_plain_copy_of_the_html_part_beside_it_is_not_shown_twice() {
        let (page, _) = page_of(
            "Content-Type: multipart/mixed; boundary=m\r\n\r\n\
             --m\r\nContent-Type: text/plain\r\n\r\nSee you at nine\r\n\
             --m\r\nContent-Type: text/html\r\n\r\n<p>See you <b>at nine</b></p>\r\n\
             --m\r\nContent-Type: text/plain\r\n\r\nList footer\r\n--m--\r\n",
        );
        let text = text_of(&page);
        assert_eq!(text.matches("See you").count(), 1, "{text}");
        assert!(text.contains("List footer") && files(&page).is_empty(), "{text}");
    }

    #[test]
    fn a_part_that_is_cut_short_keeps_what_can_be_read_and_is_reported() {
        let (page, report) = page_of(
            "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\nNo headers here\r\n\
             --b\r\nContent-Type: application/pdf; name=a.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n\
             JVBERi0xLjQKJVBERi0xLjQK!\r\n\
             --b\r\nContent-Type: application/zip; name=last.zip\r\nContent-Transfer-Encoding: base64\r\n\r\nUEsDBAo",
        );
        assert!(text_of(&page).contains("No headers here"), "{}", text_of(&page));
        assert_eq!(files(&page), ["a.pdf", "last.zip"], "{report}");
        assert!(report.contains("1 damaged part"), "{report}");
    }

    #[test]
    fn a_boundary_that_starts_like_another_does_not_end_it() {
        let (page, _) = page_of(
            "Content-Type: multipart/mixed; boundary=b\n\n--b\nContent-Type: multipart/alternative; boundary=b2\n\n\
             --b2\nContent-Type: text/plain\n\nplain\n--b2\nContent-Type: text/html\n\n<p>Rich</p>\n--b2--\n\n--b--\n",
        );
        assert_eq!(text_of(&page), "Rich");
    }

    #[test]
    fn pictures_that_stay_behind_and_guessed_text_are_reported() {
        let html = "Content-Type: text/html\r\n\r\n<p>One<img src=\"cid:gone\"><img src=\"https://example.org/a.png\"></p>\r\n";
        let (page, report) = page_of(html);
        assert!(
            report.contains("1 inline picture that is not in the message"),
            "{report}"
        );
        assert!(report.contains("1 image on the web"), "{report}");
        assert!(text_of(&page).contains("https://example.org/a.png"));
        let world = TestEnv::new();
        let env = world.env();
        let done = convert_message(b"Subject: x\r\n\r\ncaf\xe9", "mail", &env).expect("converts");
        assert_eq!(text_of(&done.pages[0].page.page), "caf\u{e9}");
        assert!(done.pages[0].report.entries.iter().any(|e| e.what == "text encoding"));
    }

    #[test]
    fn a_picture_written_into_the_html_becomes_a_picture() {
        let data = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, crate::testing::png_bytes());
        let (page, report) = page_of(&format!(
            "Content-Type: text/html\r\n\r\n<p>Logo <img src=\"data:image/png;base64,{data}\"></p>\r\n"
        ));
        assert_eq!(page.assets.len(), 1, "{report}");
    }
}
