//! The Word import read the way OpenNote's own Word export writes: theme colors, left-to-right runs, ligatures
//! that are off, outline levels, paragraph shading, "do not check spelling", drop caps, user style IDs, page
//! numbers, numbering styles, `w:lvlRestart`, and hidden text. Expected values come from ECMA-376 Part 1 and
//! [MS-DOCX], worked by hand.

use opennote_core::model::BlockData;
use serde_json::json;

use super::tests::{docx, first_page, import_bytes, summary, text_blocks};
use crate::report::{Entry, Outcome};
use crate::testing::TestEnv;
use crate::{import_docx, MemorySink};

const W: &str = r#"xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main""#;
const W14: &str = r#"xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml""#;

const THEME: &str = r#"<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements>
    <a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>
    <a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="4472C4"/></a:accent1>
    <a:accent2><a:srgbClr val="ED7D31"/></a:accent2></a:clrScheme></a:themeElements></a:theme>"#;

fn run(rpr: &str, text: &str) -> String {
    format!(r#"<w:r><w:rPr>{rpr}</w:rPr><w:t xml:space="preserve">{text}</w:t></w:r>"#)
}

fn plain(text: &str) -> String {
    format!(r#"<w:r><w:t xml:space="preserve">{text}</w:t></w:r>"#)
}

fn markdown_of(sink: &MemorySink) -> String {
    text_blocks(first_page(sink))
        .into_iter()
        .map(|(markdown, _)| markdown)
        .collect::<Vec<_>>()
        .join("\n\n")
}

#[test]
fn plain_theme_colors_stay_theme_colors() {
    // ECMA-376 Part 1, 17.3.2.6: w:themeColor wins over w:val. A plain one is the page theme's slot; a shade
    // (17.3.2.40) makes a color of its own: accent1 4472C4 at shade BF is 2F5496 (hand-worked in HSL). An
    // underline shows on spaces, so its space stays inside (R-WS-1).
    let body = format!(
        "<w:p>{}{}{}{}</w:p>",
        run(r#"<w:color w:val="4472C4" w:themeColor="accent1"/>"#, "accent"),
        run(r#"<w:color w:val="000000" w:themeColor="text1"/>"#, " text"),
        run(
            r#"<w:color w:val="2F5496" w:themeColor="accent1" w:themeShade="BF"/>"#,
            " shaded"
        ),
        run(
            r#"<w:u w:val="single" w:color="ED7D31" w:themeColor="accent2"/>"#,
            " line"
        ),
    );
    let sink = import_bytes(&docx(&body, &[("theme/theme1.xml", THEME)]));
    assert_eq!(
        markdown_of(&sink),
        "<span data-color=\"theme:accent1\">accent</span> <span data-color=\"theme:text\">text</span> \
         <span data-color=\"#2f5496\">shaded</span><u data-line-color=\"theme:accent2\"> line</u>"
    );
    assert_eq!(
        first_page(&sink).extra["theme"]["colors"]["accent1"],
        json!("#4472c4"),
        "the page theme holds the document's colors, so theme:accent1 shows as in Word"
    );
}

#[test]
fn the_color_mapping_of_the_settings_picks_the_slot() {
    // ECMA-376 Part 1, 17.15.1.20: w:t1="light1" makes text1 the theme's light color.
    let settings = format!(r#"<w:settings {W}><w:clrSchemeMapping w:bg1="dark1" w:t1="light1"/></w:settings>"#);
    let body = format!(
        "<w:p>{}</w:p>",
        run(r#"<w:color w:val="000000" w:themeColor="text1"/>"#, "light")
    );
    let sink = import_bytes(&docx(
        &body,
        &[("theme/theme1.xml", THEME), ("settings.xml", &settings)],
    ));
    assert_eq!(markdown_of(&sink), "<span data-color=\"theme:background\">light</span>");
}

#[test]
fn left_to_right_runs_and_ligatures_that_are_off_come_over() {
    // 17.3.2.30: w:rtl off is left to right. [MS-DOCX] 2.6.1.3: w14:ligatures lists the kinds that are on, so
    // "none" turns off the standard and contextual ligatures that OpenNote shows by default.
    let body = format!(
        "<w:p>{}{}</w:p>",
        run(r#"<w:rtl w:val="0"/>"#, "ltr"),
        run(r#"<w14:ligatures w14:val="none"/>"#, " flat"),
    );
    let document = body.replace("<w:p>", &format!("<w:p {W14}>"));
    let sink = import_bytes(&docx(&document, &[]));
    assert_eq!(
        markdown_of(&sink),
        "<span dir=\"ltr\">ltr</span> <span data-otf=\"clig-none liga-none\">flat</span>"
    );
}

#[test]
fn outline_levels_shading_and_no_proofing_stay_paragraph_formatting() {
    // A Normal paragraph with w:outlineLvl 0 (17.3.1.20) is a paragraph at outline level 1, not a heading. A
    // shaded paragraph whose text is bold keeps its shading: only OpenNote's callout fill makes a callout.
    // w:noProof on the paragraph mark (17.3.2.21) is "do not check spelling", language zxx.
    let body = format!(
        r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr>{}</w:p>
        <w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="FFF2CC"/></w:pPr>{}</w:p>
        <w:p><w:pPr><w:rPr><w:noProof/></w:rPr></w:pPr>{}</w:p>"#,
        plain("Outlined"),
        run("<w:b/>", "Bold on yellow"),
        plain("Unchecked"),
    );
    let sink = import_bytes(&docx(&body, &[]));
    let summary = summary(first_page(&sink));
    let block = &summary["blocks"][0];
    assert_eq!(block["markdown"], json!("Outlined\n\n**Bold on yellow**\n\nUnchecked"));
    assert_eq!(
        block["paras"],
        json!({
            "0": {"outline": 1},
            "1": {"shade": {"fill": "#fff2cc", "pattern": "clear"}},
            "2": {"lang": "zxx"}
        })
    );
}

#[test]
fn a_drop_cap_frame_joins_its_paragraph() {
    // 17.3.1.11: Word writes the letter in a framed paragraph of its own, then the rest of the paragraph.
    let body = format!(
        r#"<w:p><w:pPr><w:framePr w:dropCap="drop" w:lines="3" w:hSpace="144" w:wrap="around"
        w:vAnchor="text" w:hAnchor="text"/></w:pPr>{}</w:p><w:p>{}</w:p>"#,
        plain("O"),
        plain("nce upon a time."),
    );
    let sink = import_bytes(&docx(&body, &[]));
    let summary = summary(first_page(&sink));
    let block = &summary["blocks"][0];
    assert_eq!(block["markdown"], json!("Once upon a time."));
    // hSpace 144 twips is 7.2 points.
    assert_eq!(
        block["paras"],
        json!({"0": {"dropCap": {"mode": "drop", "lines": 3, "distance": 7.2}}})
    );
}

/// The body items of a document, read without a package.
fn items_of(body: &str) -> Vec<super::body::Item> {
    let root = crate::import::xmltree::parse(&format!("<w:document {W}><w:body>{body}</w:body></w:document>"));
    let (rels, styles, numbering) = (
        std::collections::HashMap::new(),
        super::styles::Styles::default(),
        super::numbering::Numbering::default(),
    );
    super::body::Reader::new(&rels, &styles, &numbering).document(&root)
}

const FRAME: &str = r#"<w:pPr><w:framePr w:dropCap="drop" w:lines="2" w:wrap="around" w:vAnchor="text"
    w:hAnchor="text"/></w:pPr>"#;

#[test]
fn a_drop_cap_joins_past_its_text_box_and_keeps_its_bookmarks() {
    // The frame's text box paragraph is read after the frame, so the frame is not the last item. The joined
    // paragraph keeps the bookmarks of both halves, and the text box follows it. The paragraph after the
    // joined one is a paragraph of its own.
    let body = format!(
        r#"<w:p>{FRAME}<w:bookmarkStart w:id="1" w:name="cap"/>{}<w:r><w:pict><w:txbxContent><w:p>{}</w:p>
        </w:txbxContent></w:pict></w:r></w:p><w:p><w:bookmarkStart w:id="2" w:name="rest"/>{}</w:p><w:p>{}</w:p>"#,
        plain("O"),
        plain("Boxed"),
        plain("nce upon a time."),
        plain("Next."),
    );
    let items = items_of(&body);
    let paras: Vec<_> = items
        .iter()
        .map(|item| match item {
            super::body::Item::Para(p) => (
                crate::doc::plain_text(&p.inlines),
                p.bookmarks.clone(),
                p.fmt.para.clone(),
            ),
            other => panic!("a paragraph, not {other:?}"),
        })
        .collect();
    assert_eq!(paras.len(), 3, "{paras:?}");
    assert_eq!(paras[0].0, "Once upon a time.");
    assert_eq!(paras[0].1, ["cap", "rest"]);
    assert_eq!(
        paras[0].2["dropCap"],
        json!({"mode": "drop", "lines": 2, "distance": 0})
    );
    assert_eq!(paras[1].0, "Boxed");
    assert_eq!(paras[2].0, "Next.");
    assert!(paras[2].2.get("dropCap").is_none(), "{:?}", paras[2]);
}

#[test]
fn a_drop_cap_in_a_table_cell_joins_its_paragraph() {
    // A cell keeps no paragraph formatting, but its drop cap letter still belongs to the paragraph after it.
    let body = format!(
        r#"<w:tbl><w:tr><w:tc><w:p>{FRAME}{}</w:p><w:p>{}</w:p></w:tc></w:tr></w:tbl>"#,
        plain("O"),
        plain("nce."),
    );
    let cell = match items_of(&body).into_iter().next() {
        Some(super::body::Item::Table(crate::doc::Block::Table { rows, .. })) => rows[0][0].clone(),
        other => panic!("a table, not {other:?}"),
    };
    assert_eq!(cell, vec![crate::doc::Inline::text("Once.")]);
}

#[test]
fn user_style_ids_keep_their_name_and_page_numbers_come_over() {
    // OpenNote's export writes a user style "u-note" with that ID; it must not read back as "u-u-note".
    // 17.6.12: w:pgNumType gives the page number format and first number.
    let styles = format!(
        r#"<w:styles {W}><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>
        </w:style><w:style w:type="paragraph" w:customStyle="1" w:styleId="u-note"><w:name w:val="u-note"/>
        <w:basedOn w:val="Normal"/><w:rPr><w:i/></w:rPr></w:style></w:styles>"#
    );
    let body = format!(
        r#"<w:p><w:pPr><w:pStyle w:val="u-note"/></w:pPr>{}</w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/>
        <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
        <w:pgNumType w:fmt="upperRoman" w:start="4"/></w:sectPr>"#,
        plain("A note"),
    );
    let sink = import_bytes(&docx(&body, &[("styles.xml", &styles)]));
    let page = first_page(&sink);
    let (_, data) = &text_blocks(page)[0];
    assert_eq!(data.styles.values().collect::<Vec<_>>(), ["u-note"]);
    assert!(
        page.extra["styles"].get("u-note").is_some(),
        "{:?}",
        page.extra["styles"]
    );
    assert_eq!(
        page.view.extra["text"]["pageNumbers"],
        json!({"format": "upperRoman", "start": 4})
    );
}

#[test]
fn numbering_styles_lend_their_levels_and_lvl_restart_keeps_counting() {
    // 17.9.27: numId 2's definition borrows the levels of the definition whose styleLink it names. 17.9.10:
    // level 2 has lvlRestart 0, so it never starts again: its items count 1, 2 across the level 1 item.
    let numbering = format!(
        r#"<w:numbering {W}>
        <w:abstractNum w:abstractNumId="1"><w:styleLink w:val="Outline"/>
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:lvlRestart w:val="0"/><w:numFmt w:val="decimal"/>
          <w:lvlText w:val="%2."/></w:lvl></w:abstractNum>
        <w:abstractNum w:abstractNumId="2"><w:numStyleLink w:val="Outline"/></w:abstractNum>
        <w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num></w:numbering>"#
    );
    let item = |level: u32, text: &str| {
        format!(
            r#"<w:p><w:pPr><w:numPr><w:ilvl w:val="{level}"/><w:numId w:val="2"/></w:numPr></w:pPr>{}</w:p>"#,
            plain(text)
        )
    };
    let body = [item(0, "One"), item(1, "a"), item(0, "Two"), item(1, "b")].concat();
    let sink = import_bytes(&docx(&body, &[("numbering.xml", &numbering)]));
    let summary = summary(first_page(&sink));
    let block = &summary["blocks"][0];
    assert_eq!(block["markdown"], json!("1. One\n\n   1. a\n\n2. Two\n\n   2. b"));
    assert!(block["lists"].get("a1").is_some(), "{}", block["lists"]);
}

#[test]
fn hidden_text_comes_in_visible_and_is_counted() {
    // DESIGN 9.2: hidden text (w:vanish, 17.3.2.41) stays visible and the report counts it.
    let body = format!("<w:p>{}{}</w:p>", plain("Shown "), run("<w:vanish/>", "and hidden"));
    let dir = tempfile::tempdir().expect("a temp folder");
    let path = dir.path().join("Hidden.docx");
    std::fs::write(&path, docx(&body, &[])).expect("writes the file");
    let world = TestEnv::new();
    let mut sink = MemorySink::default();
    let report = import_docx(&path, &world.env(), &mut sink).expect("imports");
    assert_eq!(markdown_of(&sink), "Shown and hidden");
    let text = format!("{report:?}");
    assert!(text.contains("1 piece of hidden text"), "{text}");
}

/// Imports a Word file and gives its report as text too.
fn import_with_report(bytes: &[u8]) -> (MemorySink, String) {
    let dir = tempfile::tempdir().expect("a temp folder");
    let path = dir.path().join("Document.docx");
    std::fs::write(&path, bytes).expect("writes the file");
    let world = TestEnv::new();
    let mut sink = MemorySink::default();
    let report = import_docx(&path, &world.env(), &mut sink).expect("imports");
    (sink, report.to_markdown())
}

/// The Markdown of the cells of the page's first table.
fn table_of(sink: &MemorySink) -> Vec<Vec<String>> {
    let table = first_page(sink).blocks.iter().find_map(|b| match &b.data {
        BlockData::Table(t) => Some(t.clone()),
        _ => None,
    });
    let table = table.expect("a table");
    let cell = |row: &opennote_core::model::TableRow, c: usize| row.cells[&table.columns[c].id].markdown.clone();
    let columns = 0..table.columns.len();
    table
        .rows
        .iter()
        .map(|row| columns.clone().map(|c| cell(row, c)).collect())
        .collect()
}

/// Imports a body. Returns how many pages it made, then what the report skipped in the document, then in its pages.
fn skipped_of(body: &str) -> (usize, Vec<String>, Vec<String>) {
    let dir = tempfile::tempdir().expect("a temp folder");
    let path = dir.path().join("Document.docx");
    std::fs::write(&path, docx(body, &[])).expect("writes the file");
    let world = TestEnv::new();
    let mut sink = MemorySink::default();
    let report = import_docx(&path, &world.env(), &mut sink).expect("imports");
    let skipped = |entries: &[Entry]| -> Vec<String> {
        entries
            .iter()
            .filter(|e| e.outcome == Outcome::Skipped)
            .map(|e| e.what.clone())
            .collect()
    };
    let pages = report.pages.iter().flat_map(|p| p.entries.clone()).collect::<Vec<_>>();
    (sink.pages.len(), skipped(&report.general.entries), skipped(&pages))
}

/// An equation with a part that has no TeX, so it is left out.
const EQUATION: &str = "<m:oMath><m:newThing><m:r><m:t>x</m:t></m:r></m:newThing></m:oMath>";

#[test]
fn equations_come_over_as_math() {
    let fraction = "<m:oMath><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num>\
                    <m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath>";
    let body = format!(
        "<w:p>{}{fraction}{}</w:p><w:p><m:oMathPara>{fraction}</m:oMathPara></w:p>\
         <w:tbl><w:tr><w:tc><w:p>{fraction}</w:p></w:tc></w:tr></w:tbl>",
        plain("Half is "),
        plain(" here.")
    );
    let sink = import_bytes(&docx(&body, &[]));
    assert_eq!(
        markdown_of(&sink),
        "Half is $\\frac{a}{b}$ here.\n\n$$\n\\frac{a}{b}\n$$"
    );
    assert_eq!(table_of(&sink), [["$\\frac{a}{b}$"]]);
    let (_, general, _) = skipped_of(&body);
    assert!(general.is_empty(), "{general:?}");
}

#[test]
fn equations_are_counted_once_each_wherever_the_body_holds_them() {
    let body = format!(
        "<w:p>{}{EQUATION}</w:p><w:p><m:oMathPara>{EQUATION}</m:oMathPara></w:p>\
         <w:tbl><w:tr><w:tc><w:p>{EQUATION}</w:p></w:tc></w:tr></w:tbl>\
         <w:sdt><w:sdtContent><w:p>{EQUATION}</w:p></w:sdtContent></w:sdt>",
        plain("Text")
    );
    let (pages, general, by_page) = skipped_of(&body);
    assert_eq!((pages, general), (1, vec!["4 Word equations".to_owned()]));
    assert!(by_page.is_empty(), "{by_page:?}");
}

#[test]
fn a_document_or_page_emptied_of_equations_says_so() {
    let only = format!("<w:p><m:oMathPara>{EQUATION}</m:oMathPara></w:p>");
    let (pages, general, _) = skipped_of(&only);
    assert_eq!(pages, 0);
    assert_eq!(general, ["1 Word equation", "document \"Document\""]);

    let titled = format!(
        r#"<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>{}</w:p>{only}"#,
        plain("Formulas")
    );
    let (pages, _, by_page) = skipped_of(&titled);
    assert_eq!((pages, by_page), (1, vec!["the page's content".to_owned()]));
}

#[test]
fn symbols_come_over_as_the_characters_they_show() {
    let sym = |font: &str, code: &str| format!(r#"<w:r><w:sym w:font="{font}" w:char="{code}"/></w:r>"#);
    let body = format!(
        "<w:p>{}{}{}{}{}{}</w:p>",
        plain("A "),
        sym("Wingdings", "F0E0"),
        plain(" B "),
        sym("Symbol", "F061"),
        sym("Times New Roman", "2122"),
        sym("Wingdings", "F0FE"),
    );
    let sink = import_bytes(&docx(&body, &[]));
    assert_eq!(markdown_of(&sink), "A \u{2192} B \u{3b1}\u{2122}\u{2611}");
    assert!(skipped_of(&body).1.is_empty());

    let unknown = format!("<w:p>{}{}</w:p>", plain("Box "), sym("Webdings", "F0A5"));
    let (_, general, _) = skipped_of(&unknown);
    assert_eq!(general, ["1 symbol"]);
}

#[test]
fn rows_and_cells_inside_content_controls_come_over() {
    let cell = |text: &str| format!("<w:tc><w:p>{}</w:p></w:tc>", plain(text));
    let control = |inner: &str| format!("<w:sdt><w:sdtPr/><w:sdtContent>{inner}</w:sdtContent></w:sdt>");
    let row = |cells: &str| format!("<w:tr>{cells}</w:tr>");
    let body = format!(
        "<w:tbl>{}{}{}</w:tbl>",
        row(&(cell("Name") + &cell("City"))),
        row(&(control(&cell("Ann")) + &cell("Oslo"))),
        control(&(control(&row(&(cell("Bob") + &cell("Rome")))) + &row(&(cell("Cy") + &cell("Bern"))))),
    );
    assert_eq!(
        table_of(&import_bytes(&docx(&body, &[]))),
        [["Name", "City"], ["Ann", "Oslo"], ["Bob", "Rome"], ["Cy", "Bern"]]
    );
}

const PICTURE: &str = r#"<w:r><w:drawing><wp:inline><wp:docPr id="1" name="P" descr="A logo"/>
    <a:blip r:embed="rId9"/></wp:inline></w:drawing></w:r>"#;

/// Imports a body whose [`PICTURE`] is in the file. Returns each page's title, and its blocks as Markdown or `picture`.
fn pages_with_picture(body: &str) -> Vec<(String, Vec<String>)> {
    let png = crate::testing::png_bytes();
    let document = format!("<w:document {W}><w:body>{body}</w:body></w:document>");
    let rels = r#"<Relationships><Relationship Id="rId9" Target="media/a.png"/></Relationships>"#;
    let sink = import_bytes(&crate::testing::zip_bytes(&[
        ("word/document.xml", document.as_bytes()),
        ("word/_rels/document.xml.rels", rels.as_bytes()),
        ("word/media/a.png", &png),
    ]));
    let shown = |page: &opennote_core::model::Page| {
        let mut blocks: Vec<_> = page.blocks.iter().collect();
        blocks.sort_by(|a, b| a.order.cmp(&b.order));
        let text = |b: &std::sync::Arc<opennote_core::model::Block>| match &b.data {
            BlockData::Text(t) => t.markdown.to_string(),
            BlockData::Image(_) => "picture".to_owned(),
            _ => "other".to_owned(),
        };
        blocks.into_iter().map(text).collect()
    };
    sink.pages
        .iter()
        .map(|(_, p)| (p.page.title.clone(), shown(&p.page)))
        .collect()
}

#[test]
fn a_picture_in_the_line_that_gives_the_title_stays_on_the_page() {
    let page_break = r#"<w:p><w:r><w:br w:type="page"/></w:r></w:p>"#;
    let words = |text: &str| format!("<w:p>{}</w:p>", plain(text));
    // Each part starts with a picture of its own, and the document has no titles.
    let body = format!(
        "<w:p>{PICTURE}</w:p>{}{page_break}<w:p>{PICTURE}{}</w:p>{}",
        words("First text"),
        plain("Second"),
        words("Second text")
    );
    let picture = || "picture".to_owned();
    assert_eq!(
        pages_with_picture(&body),
        [
            ("Document 1".to_owned(), vec![picture(), "First text".to_owned()]),
            ("Second".to_owned(), vec![picture(), "Second text".to_owned()]),
        ]
    );
    // A logo in the Title line.
    let body = format!(
        r#"<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>{PICTURE}{}</w:p>{}"#,
        plain("Plan"),
        words("Text")
    );
    assert_eq!(
        pages_with_picture(&body),
        [("Plan".to_owned(), vec![picture(), "Text".to_owned()])]
    );
}

#[test]
fn a_note_on_the_title_stays_on_the_page() {
    let body = format!(
        r#"<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>{}<w:r><w:footnoteReference w:id="2"/></w:r></w:p><w:p>{}</w:p>"#,
        plain("Plan"),
        plain("Text")
    );
    let notes = format!(
        r#"<w:footnotes {W}><w:footnote w:id="2"><w:p>{}</w:p></w:footnote></w:footnotes>"#,
        plain("With thanks")
    );
    let sink = import_bytes(&docx(&body, &[("footnotes.xml", &notes)]));
    let page = first_page(&sink);
    assert_eq!(page.title, "Plan");
    assert!(text_blocks(page).iter().any(|(_, t)| t.extra.contains_key("notes")));
}

#[test]
fn cells_keep_their_column_past_merges_and_skipped_columns() {
    let cell = |props: &str, text: &str| format!("<w:tc><w:tcPr>{props}</w:tcPr><w:p>{}</w:p></w:tc>", plain(text));
    let body = format!(
        "<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid>\
         <w:tr>{}{}</w:tr><w:tr>{}{}</w:tr>\
         <w:tr><w:trPr><w:gridBefore w:val=\"2\"/></w:trPr>{}</w:tr></w:tbl>",
        cell(r#"<w:gridSpan w:val="2"/><w:vMerge w:val="restart"/>"#, "Tall"),
        cell("", "r1"),
        cell(r#"<w:gridSpan w:val="2"/><w:vMerge/>"#, ""),
        cell("", "r2"),
        cell("", "r3"),
    );
    let (sink, report) = import_with_report(&docx(&body, &[]));
    assert_eq!(table_of(&sink), [["Tall", "", "r1"], ["", "", "r2"], ["", "", "r3"]]);
    assert!(report.contains("2 merged table cells"), "{report}");
}

#[test]
fn lists_code_and_tables_inside_a_cell_keep_their_lines() {
    let item = |num: u32, level: u32, text: &str| {
        format!(
            r#"<w:p><w:pPr><w:numPr><w:ilvl w:val="{level}"/><w:numId w:val="{num}"/></w:numPr></w:pPr>{}</w:p>"#,
            plain(text)
        )
    };
    let code = |text: &str| format!(r#"<w:p><w:pPr><w:pStyle w:val="Code"/></w:pPr>{}</w:p>"#, plain(text));
    let small = |text: &str| format!("<w:tc><w:p>{}</w:p></w:tc>", plain(text));
    let nested = format!(
        "<w:tbl><w:tr>{}{}</w:tr><w:tr>{}{}</w:tr></w:tbl>",
        small("a"),
        small("b"),
        small("c"),
        small("d")
    );
    let body = format!(
        "<w:tbl><w:tr><w:tc>{}{}{}{}</w:tc><w:tc>{}</w:tc><w:tc>{nested}<w:p/></w:tc></w:tr></w:tbl>",
        item(1, 0, "first"),
        item(1, 0, "second"),
        item(1, 1, "inner"),
        item(2, 0, "dot"),
        code("if x:") + &code("    go()"),
    );
    let numbering = format!(
        r#"<w:numbering {W}><w:abstractNum w:abstractNumId="0">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
        <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/></w:lvl></w:abstractNum>
        <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="-"/></w:lvl></w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>"#
    );
    let styles = format!(
        r#"<w:styles {W}><w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/></w:style></w:styles>"#
    );
    let (sink, report) = import_with_report(&docx(&body, &[("numbering.xml", &numbering), ("styles.xml", &styles)]));
    let cells = table_of(&sink);
    let want = [
        "1\\. first\\\n2\\. second\\\n\u{2003}1. inner\\\n\u{2022} dot",
        "`if x:`\\\n`    go()`",
        "a \\| b\\\nc \\| d",
    ];
    assert_eq!(cells[0], want);
    assert!(report.contains("1 table inside a table"), "{report}");
    assert!(
        report.contains("6 list items, quotes, and lines of code in table cells"),
        "{report}"
    );
}

#[test]
fn text_with_a_reading_aid_or_a_set_direction_comes_over() {
    let body = format!(
        "<w:p>{}<w:r><w:ruby><w:rt>{}</w:rt><w:rubyBase>{}</w:rubyBase></w:ruby></w:r>\
         <w:bdo w:val=\"ltr\">{}</w:bdo><w:dir w:val=\"ltr\">{}</w:dir></w:p>",
        plain("In "),
        plain("\u{3068}\u{3046}"),
        plain("\u{6771}"),
        plain(" one"),
        plain(" two"),
    );
    let (sink, report) = import_with_report(&docx(&body, &[]));
    assert_eq!(markdown_of(&sink), "In \u{6771} one two");
    assert!(report.contains("1 reading aid"), "{report}");
}

#[test]
fn a_document_inside_the_document_is_reported() {
    let body = format!(r#"<w:p>{}</w:p><w:altChunk r:id="rId5"/>"#, plain("Before"));
    assert_eq!(skipped_of(&body).1, ["1 inserted file"]);
}

#[test]
fn numbered_lists_in_table_cells_count_on() {
    let numbering = format!(
        r#"<w:numbering {W}><w:abstractNum w:abstractNumId="0">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
        <w:num w:numId="3"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/>
        </w:lvlOverride></w:num></w:numbering>"#
    );
    let styles = format!(
        r#"<w:styles {W}><w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/></w:style></w:styles>"#
    );
    let item = |props: &str, text: &str| format!("<w:p><w:pPr>{props}</w:pPr>{}</w:p>", plain(text));
    let restarted = r#"<w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr>"#;
    let named = r#"<w:pStyle w:val="ListNumber"/>"#;
    let body = format!(
        "<w:tbl><w:tr><w:tc>{}{}</w:tc><w:tc>{}{}</w:tc></w:tr></w:tbl>",
        item(restarted, "a"),
        item(restarted, "b"),
        item(named, "c"),
        item(named, "d"),
    );
    let sink = import_bytes(&docx(&body, &[("numbering.xml", &numbering), ("styles.xml", &styles)]));
    assert_eq!(table_of(&sink)[0], ["1\\. a\\\n2\\. b", "1\\. c\\\n2\\. d"]);
}

#[test]
fn an_equation_in_the_title_line_stays_on_the_page() {
    let body = format!(
        r#"<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>{}<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p><w:p>{}</w:p>"#,
        plain("Area "),
        plain("Text")
    );
    let sink = import_bytes(&docx(&body, &[]));
    assert_eq!(first_page(&sink).title, "Area");
    assert!(markdown_of(&sink).contains("$x$"), "{}", markdown_of(&sink));
}

#[test]
fn neighboring_equations_stay_apart() {
    let math = |text: &str| format!("<m:oMath><m:r><m:t>{text}</m:t></m:r></m:oMath>");
    let body = format!("<w:p>{}{}</w:p>", math("\u{3b1}"), math("x"));
    let sink = import_bytes(&docx(&body, &[]));
    assert_eq!(markdown_of(&sink), "$\\alpha$ $x$");
}

#[test]
fn hidden_runs_of_an_equation_are_counted_as_hidden_text() {
    let body = format!(
        "<w:p>{}<m:oMath><m:r><w:rPr><w:vanish/></w:rPr><m:t>x</m:t></m:r></m:oMath></w:p>",
        plain("Shown ")
    );
    let (_, report) = import_with_report(&docx(&body, &[]));
    assert!(report.contains("1 piece of hidden text"), "{report}");
}

#[test]
fn a_link_in_a_code_line_of_a_cell_keeps_its_address() {
    let styles = format!(
        r#"<w:styles {W}><w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/></w:style></w:styles>"#
    );
    let body = format!(
        r#"<w:tbl><w:tr><w:tc><w:p><w:pPr><w:pStyle w:val="Code"/></w:pPr>
        <w:fldSimple w:instr='HYPERLINK "https://example.org/"'>{}</w:fldSimple></w:p></w:tc></w:tr></w:tbl>"#,
        plain("docs")
    );
    let sink = import_bytes(&docx(&body, &[("styles.xml", &styles)]));
    let cell = &table_of(&sink)[0][0];
    assert!(
        cell.contains("`docs`") && cell.contains("](https://example.org/)"),
        "{cell}"
    );
}
