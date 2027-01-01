//! Importing a tiny hand-written Evernote export (`data/sample.enex`).

use std::path::Path;

use opennote_core::model::{BlockData, Page};
use opennote_interop::testing::{at, png_bytes, TestEnv};
use opennote_interop::{detect, import_enex, import_enex_reader, MemorySink, Report, SourceKind};

const SAMPLE: &str = include_str!("data/sample.enex");

fn texts(page: &Page) -> String {
    let blocks = page.blocks.iter().filter_map(|block| match &block.data {
        BlockData::Text(text) => Some(text.markdown.to_string()),
        _ => None,
    });
    blocks.collect::<Vec<_>>().join("\n\n")
}

fn kinds(page: &Page) -> Vec<&str> {
    page.blocks.iter().map(|b| b.type_name()).collect()
}

fn import(enex: &str) -> (MemorySink, Report) {
    let world = TestEnv::new();
    let mut sink = MemorySink::default();
    let report = import_enex_reader(enex.as_bytes(), "Lab", &world.env(), &mut sink).expect("imports");
    (sink, report)
}

#[test]
fn notes_keep_their_titles_dates_and_tags() {
    let (sink, _) = import(SAMPLE);
    assert_eq!(sink.notebook.as_ref().expect("a notebook").title, "Lab");
    assert_eq!(sink.sections.len(), 1);
    assert_eq!(sink.pages.len(), 2);
    let lab = &sink.pages[0].1.page;
    assert_eq!(lab.title, "Lab notes & ideas");
    assert_eq!(lab.created, at("2024-01-05T14:30:00Z"));
    assert_eq!(lab.modified, at("2024-01-06T10:15:00Z"));
    assert_eq!(lab.tags, vec!["biology", "exam/unit-3"]);
    let clip = &sink.pages[1].1.page;
    assert_eq!(
        clip.created,
        at("2026-09-30T14:00:00Z"),
        "a note with no date gets the date of the import"
    );
    let entries = &sink.sections[0].pages;
    assert_eq!(
        entries.iter().map(|e| e.title.as_str()).collect::<Vec<_>>(),
        vec!["Lab notes & ideas", "Web clip"]
    );
}

#[test]
fn enml_becomes_formatted_text_lists_tasks_quotes_code_and_tables() {
    let (sink, _) = import(SAMPLE);
    let lab = &sink.pages[0].1.page;
    let text = texts(lab);
    assert!(
        text.contains("Plants make **sugar** from *light* and <u>water</u>. See [the leaf](https://example.org/leaf)"),
        "{text}"
    );
    assert!(
        text.contains("and another note."),
        "the Evernote link keeps only its text: {text}"
    );
    assert!(
        text.contains("**<span data-color=\"#c00000\">Red and bold</span>**"),
        "{text}"
    );
    assert!(text.contains("- [x] Read chapter 8\n- [ ] Write the report"), "{text}");
    assert!(text.contains("- First point\n- Second **point**"), "{text}");
    assert!(text.contains("> Life finds a way."), "{text}");
    assert!(text.contains("```\nlet x = 1;\nlet y = 2;\n```"), "{text}");
    assert!(text.contains("Secret: \\[encrypted text left out"), "{text}");
    let table = lab.blocks.iter().find_map(|b| match &b.data {
        BlockData::Table(table) => Some(table.clone()),
        _ => None,
    });
    let table = table.expect("a table block");
    assert!(table.header);
    assert_eq!(table.rows.len(), 2);
}

#[test]
fn attachments_become_assets_and_blocks_and_unplaced_ones_go_last() {
    let (sink, _) = import(SAMPLE);
    let (_, imported) = &sink.pages[0];
    let lab = &imported.page;
    assert_eq!(
        kinds(lab),
        vec!["text", "image", "text", "file", "text", "table", "text", "file", "text"]
    );
    assert_eq!(lab.assets.len(), 3);
    assert!(imported.asset_bytes.values().any(|bytes| bytes == &png_bytes()));
    assert!(lab
        .assets
        .values()
        .any(|a| a.name == "Leaf section.png" && a.mime == "image/png" && a.width == Some(1)));
    assert!(lab.assets.values().any(|a| a.name == "loose.txt"));
    assert!(texts(lab).ends_with("Source: [https://example.org/source](https://example.org/source)"));
    let clip = texts(&sink.pages[1].1.page);
    assert!(clip.contains("[A picture](https://example.org/pic.png)"), "{clip}");
}

#[test]
fn the_report_lists_what_came_over_what_changed_and_what_was_skipped() {
    let (_, report) = import(SAMPLE);
    let text = report.to_markdown();
    assert!(text.contains("Evernote export \"Lab\""), "{text}");
    assert!(text.contains("Came over: original dates"), "{text}");
    assert!(text.contains("Came over: 1 image"), "{text}");
    assert!(
        text.contains("Simplified: 1 attachment that the text did not show"),
        "{text}"
    );
    assert!(text.contains("Simplified: 1 link to another Evernote note"), "{text}");
    assert!(text.contains("Skipped: 1 encrypted passage"), "{text}");
    assert!(
        text.contains("Skipped: note details, such as author and location"),
        "{text}"
    );
    assert!(text.contains("Simplified: 1 image on the web"), "{text}");
}

#[test]
fn a_file_on_disk_imports_like_its_text() {
    let world = TestEnv::new();
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/data/sample.enex");
    let mut sink = MemorySink::default();
    let report = import_enex(&path, &world.env(), &mut sink).expect("imports");
    assert_eq!(sink.notebook.as_ref().expect("a notebook").title, "sample");
    assert_eq!(sink.pages.len(), 2);
    assert_eq!(report.pages.len(), 2);
}

#[test]
fn a_file_cut_short_keeps_the_notes_before_the_cut() {
    let cut = SAMPLE.find("<title>Web clip</title>").expect("the second note") + 10;
    let (sink, report) = import(&SAMPLE[..cut]);
    assert_eq!(sink.pages.len(), 1);
    let skipped = &report.general.entries;
    assert!(skipped.iter().any(|e| e.what == "the rest of the file"), "{skipped:?}");
}

#[test]
fn a_folder_imports_the_files_in_its_subfolders_too() {
    let dir = tempfile::tempdir().expect("a temp folder");
    let root = dir.path().join("Evernote");
    std::fs::create_dir_all(root.join("School")).expect("creates");
    let note = "<en-export><note><title>A note</title></note></en-export>";
    std::fs::write(root.join("School/Lab.enex"), note).expect("writes");
    assert_eq!(detect(&root).expect("known").kind, SourceKind::Evernote);
    for (top, expected) in [(false, vec!["School / Lab"]), (true, vec!["Lab", "School / Lab"])] {
        if top {
            std::fs::write(root.join("Lab.enex"), note).expect("writes");
        }
        let world = TestEnv::new();
        let mut sink = MemorySink::default();
        import_enex(&root, &world.env(), &mut sink).expect("imports");
        let names: Vec<&str> = sink.sections.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(names, expected);
    }
}

/// An export with one note, whose ENML is `body`.
fn note_of(body: &str) -> String {
    format!(
        "<en-export><note><title>N</title><content><![CDATA[<en-note>{body}</en-note>]]></content></note></en-export>"
    )
}

#[test]
fn encrypted_text_is_left_out_with_its_hint_also_inside_code() {
    let secret = "<en-crypt hint=\"pet name\">U2VjcmV0</en-crypt>";
    let (sink, report) = import(&note_of(&format!("<div>{secret}</div><pre>{secret}</pre>")));
    let text = texts(&sink.pages[0].1.page);
    assert!(!text.contains("U2VjcmV0"), "{text}");
    assert_eq!(
        text.matches("encrypted text left out, hint: pet name").count(),
        2,
        "{text}"
    );
    let report = report.to_markdown();
    assert!(report.contains("Skipped: 2 encrypted passages"), "{report}");
}

#[test]
fn a_list_that_starts_at_the_largest_number_does_not_overflow() {
    let list = "<ol start=\"18446744073709551615\"><li>one</li><li>two</li></ol>";
    let (sink, _) = import(&note_of(&format!("<table><tr><td>{list}</td></tr></table>{list}")));
    let page = &sink.pages[0].1.page;
    assert!(texts(page).contains("two"), "{}", texts(page));
    assert!(format!("{:?}", cells(page)).contains("two"));
}

/// The cells of the page's first table, as Markdown, row by row.
fn cells(page: &Page) -> Vec<Vec<String>> {
    let table = page.blocks.iter().find_map(|b| match &b.data {
        BlockData::Table(table) => Some(table.clone()),
        _ => None,
    });
    let table = table.expect("a table block");
    let cell = |row: usize, column: usize| {
        let found = table.rows[row].cells.get(&table.columns[column].id);
        found.map_or_else(String::new, |c| c.markdown.to_string())
    };
    (0..table.rows.len())
        .map(|r| (0..table.columns.len()).map(|c| cell(r, c)).collect())
        .collect()
}

#[test]
fn lists_code_quotes_and_tables_inside_a_cell_keep_their_text() {
    let (sink, report) = import(&note_of(
        "<table><tr><td><ul><li>Milk</li><li>Eggs</li></ul></td><td><div><en-todo checked=\"true\"/>Call</div></td></tr>\
         <tr><td><pre>let x = 1;</pre></td><td><blockquote><div>Quoted</div></blockquote>\
         <table><tr><td>in</td><td>side</td></tr></table></td></tr></table>",
    ));
    let cells = cells(&sink.pages[0].1.page);
    assert!(
        cells[0][0].contains("Milk") && cells[0][0].contains("Eggs"),
        "{cells:?}"
    );
    assert!(cells[0][1].contains("\u{2611} Call"), "{cells:?}");
    assert!(cells[1][0].contains("`let x = 1;`"), "{cells:?}");
    assert!(
        cells[1][1].contains("Quoted") && cells[1][1].contains("in \\| side"),
        "{cells:?}"
    );
    let text = report.to_markdown();
    assert!(text.contains("Simplified: 5 parts of table cells"), "{text}");
}

#[test]
fn cells_that_span_rows_and_columns_keep_the_others_in_their_columns() {
    let (sink, report) = import(&note_of(
        "<table><tr><td rowspan=\"2\">A</td><td colspan=\"2\">B</td><td>C</td></tr>\
         <tr><td>D</td><td>E</td><td>F</td></tr><tr><td>G</td><td>H</td><td>I</td><td>J</td></tr></table>",
    ));
    let cells = cells(&sink.pages[0].1.page);
    assert_eq!(cells, [["A", "B", "", "C"], ["", "D", "E", "F"], ["G", "H", "I", "J"]]);
    assert!(
        report.to_markdown().contains("Simplified: 2 merged table cells"),
        "{}",
        report.to_markdown()
    );
}

#[test]
fn every_check_box_of_a_note_keeps_its_state() {
    let (sink, _) = import(&note_of(
        "<div><en-todo checked=\"true\"/>One<br/><en-todo/>Two<br/>plain</div>\
         <div>Maybe <en-todo/>three</div>\
         <ul style=\"--en-todo:true;\"><li style=\"--en-checked:true;\"><div>New one</div></li>\
         <li style=\"--en-checked:false;\"><div>New two</div></li></ul>",
    ));
    let text = texts(&sink.pages[0].1.page);
    assert!(text.contains("- [x] One\n- [ ] Two\n"), "{text}");
    assert!(
        text.contains("plain") && text.contains("Maybe \u{2610} three"),
        "{text}"
    );
    assert!(text.contains("- [x] New one\n- [ ] New two"), "{text}");
    assert!(!text.contains(['\u{e000}', '\u{e001}']), "{text}");
}

#[test]
fn a_list_directly_inside_a_list_stays_a_list_under_the_item_above_it() {
    let (sink, _) = import(&note_of(
        "<ul><li><div>Top</div></li><ul><li><div>Under</div></li><li><div>Under too</div></li></ul><li><div>Next</div></li></ul>",
    ));
    let text = texts(&sink.pages[0].1.page);
    assert_eq!(text.trim(), "- Top\n\n  - Under\n  - Under too\n\n- Next");
}

#[test]
fn the_tasks_of_a_note_come_over_as_a_list() {
    let enex = "<en-export><note><title>N</title><content><![CDATA[<en-note><div>Text</div></en-note>]]></content>\
        <task><title>Call Ann</title><taskStatus>completed</taskStatus></task>\
        <task><title>Write &amp; send</title><taskStatus>open</taskStatus><dueDate>20240105T143000Z</dueDate></task>\
        </note></en-export>";
    let (sink, report) = import(enex);
    let text = texts(&sink.pages[0].1.page);
    assert!(text.contains("- [x] Call Ann\n- [ ] Write & send"), "{text}");
    let report = report.to_markdown();
    assert!(report.contains("2 tasks") && report.contains("due dates"), "{report}");
}
