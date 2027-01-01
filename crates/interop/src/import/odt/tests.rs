//! Tests of the OpenDocument text reader, on small files made here.

use std::io::Cursor;

use super::*;
use crate::testing::{png_bytes, zip_bytes, TestEnv};

const CONTENT: &str = r#"<office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="b" xmlns:xlink="x" xmlns:draw="d">
  <office:automatic-styles>
    <style:style style:name="T1"><style:text-properties fo:font-weight="bold"/></style:style>
    <text:list-style style:name="L1"><text:list-level-style-number/></text:list-style>
  </office:automatic-styles>
  <office:body><office:text>
    <text:h text:outline-level="1">Plan</text:h>
    <text:p>Some <text:span text:style-name="T1">bold</text:span> text with a
      <text:a xlink:href="https://example.org/">link</text:a>.</text:p>
    <text:list text:style-name="L1"><text:list-item><text:p>First</text:p></text:list-item>
      <text:list-item><text:p>Second</text:p></text:list-item></text:list>
    <table:table><table:table-header-rows><table:table-row>
      <table:table-cell><text:p>Name</text:p></table:table-cell><table:table-cell><text:p>Qty</text:p></table:table-cell>
    </table:table-row></table:table-header-rows>
    <table:table-row><table:table-cell><text:p>Pens</text:p></table:table-cell>
      <table:table-cell><text:p>4</text:p></table:table-cell></table:table-row></table:table>
    <text:p><draw:frame><draw:image xlink:href="Pictures/a.png"/></draw:frame></text:p>
  </office:text></office:body></office:document-content>"#;

#[test]
fn a_text_document_becomes_a_page_with_its_formatting() {
    let bytes = zip_bytes(&[
        ("content.xml", CONTENT.as_bytes()),
        ("Pictures/a.png", &png_bytes()),
        (
            "meta.xml",
            b"<office:document-meta><office:meta><dc:title>Quarter plan</dc:title>\
              <meta:keyword>work</meta:keyword></office:meta></office:document-meta>",
        ),
    ]);
    let mut parts = Parts::from_reader(Cursor::new(bytes)).expect("opens");
    let world = TestEnv::new();
    let env = world.env();
    let done = convert_parts(&mut parts, "plan", &env).expect("converts");
    let page = &done.pages[0].page.page;
    assert_eq!(page.title, "Quarter plan");
    assert_eq!(page.tags, ["work"]);
    assert_eq!(page.blocks.len(), 3, "text, table, image");
    let text = page.blocks.iter().find_map(|b| match &b.data {
        opennote_core::model::BlockData::Text(t) => Some(t.markdown.to_string()),
        _ => None,
    });
    let text = text.expect("a text block");
    assert!(text.contains("# Plan") && text.contains("**bold**"), "{text}");
    assert!(
        text.contains("[link](https://example.org/)") && text.contains("1. First"),
        "{text}"
    );
}

/// The Markdown of the first text block of a converted `content.xml` body.
fn import_text(styles: &str, body: &str) -> String {
    let xml = format!(
        r#"<office:document-content xmlns:office="o" xmlns:text="t"><office:font-face-decls>
        <style:font-face style:name="Liberation Serif1" svg:font-family="&apos;Liberation Serif&apos;, serif"/>
        </office:font-face-decls><office:automatic-styles>{styles}</office:automatic-styles>
        <office:body><office:text>{body}</office:text></office:body></office:document-content>"#
    );
    let bytes = zip_bytes(&[("content.xml", xml.as_bytes())]);
    let mut parts = Parts::from_reader(Cursor::new(bytes)).expect("opens");
    let world = TestEnv::new();
    let env = world.env();
    let done = convert_parts(&mut parts, "plan", &env).expect("converts");
    let text = done.pages[0]
        .page
        .page
        .blocks
        .iter()
        .find_map(|b| match &b.data {
            opennote_core::model::BlockData::Text(t) => Some(t.markdown.to_string()),
            _ => None,
        })
        .expect("a text block");
    text
}

#[test]
fn a_bold_span_inside_a_font_span_keeps_the_font() {
    let styles = r#"<style:style style:name="T1" style:family="text"><style:text-properties fo:font-family="Georgia"/></style:style>
        <style:style style:name="T2" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
        <style:style style:name="P1" style:family="paragraph"><style:text-properties fo:font-family="Georgia"/></style:style>"#;
    let nested = import_text(
        styles,
        r#"<text:p><text:span text:style-name="T1">one <text:span text:style-name="T2">two</text:span> three</text:span></text:p>"#,
    );
    // Every word keeps Georgia, the bold one too.
    assert_eq!(nested.matches("data-font=\"Georgia\"").count(), 3, "{nested}");
    assert!(
        nested.contains("**<span data-font=\"Georgia\">two</span>**"),
        "{nested}"
    );
    let para = import_text(
        styles,
        r#"<text:p text:style-name="P1">a <text:span text:style-name="T2">b</text:span> c</text:p>"#,
    );
    assert!(para.contains("<span data-font=\"Georgia\">b</span>"), "{para}");
}

#[test]
fn declared_fonts_sizes_and_spacing_import_in_the_grammar_units() {
    let styles = r##"<style:style style:name="T1" style:family="text"><style:text-properties style:font-name="Liberation Serif1"
          fo:font-size="10.5pt" fo:letter-spacing="0.035cm" style:text-underline-style="wave"
          style:text-underline-color="#ff0000"/></style:style>"##;
    let out = import_text(
        styles,
        r#"<text:p><text:span text:style-name="T1">x</text:span></text:p>"#,
    );
    // The face declaration names the family; 0.035 cm is 0.992 pt, which rounds to 1 on the 0.05 step.
    assert!(
        out.contains("Liberation Serif") && !out.contains("Liberation Serif1"),
        "{out}"
    );
    assert!(
        out.contains("data-size=\"10.5\"")
            && out.contains("data-line=\"wave\"")
            && out.contains("data-line-color=\"#ff0000\""),
        "{out}"
    );
    assert!(out.contains("data-tracking=\"1\""), "{out}");
}

#[test]
fn a_file_without_content_is_refused_with_its_name() {
    let bytes = zip_bytes(&[("mimetype", b"x")]);
    let mut parts = Parts::from_reader(Cursor::new(bytes)).expect("opens");
    let world = TestEnv::new();
    let env = world.env();
    let error = convert_parts(&mut parts, "plan", &env)
        .map(|_| ())
        .expect_err("refused");
    assert!(error.to_string().contains("content.xml"), "{error}");
}

#[test]
fn repeated_cells_and_rows_stop_at_the_table_cell_budget() {
    // 600 cells repeated 64 times each, in a row repeated 64 times, make 2.5 million cells from a file of
    // 60 KB. A larger file multiplies that into billions.
    let cell = r#"<table:table-cell table:number-columns-repeated="64"><text:p>x</text:p></table:table-cell>"#;
    let xml = format!(
        r#"<table:table><table:table-row table:number-rows-repeated="64">{}</table:table-row></table:table>"#,
        cell.repeat(600)
    );
    let root = super::super::xmltree::parse(&xml);
    let styles = Styles::default();
    let mut walker = Walker {
        styles: &styles,
        stats: Stats::default(),
        first_title: None,
    };
    let Block::Table { rows, .. } = walker.table(&root, false) else {
        panic!("a table");
    };
    let cells: usize = rows.iter().map(Vec::len).sum();
    assert!(cells <= MAX_TABLE_CELLS, "{cells} cells");
    assert_eq!(rows[0].len(), 600 * 64);
}

/// The page's blocks in order as Markdown or `picture`, and the report's lines, for a body with one picture.
fn shown(body: &str) -> (Vec<String>, Vec<String>) {
    let xml = format!(
        r#"<office:document-content><office:body><office:text>{body}</office:text></office:body></office:document-content>"#
    );
    let bytes = zip_bytes(&[("content.xml", xml.as_bytes()), ("Pictures/a.png", &png_bytes())]);
    let mut parts = Parts::from_reader(Cursor::new(bytes)).expect("opens");
    let world = TestEnv::new();
    let done = convert_parts(&mut parts, "plan", &world.env()).expect("converts");
    let mut blocks: Vec<_> = done.pages[0].page.page.blocks.iter().collect();
    blocks.sort_by(|a, b| a.order.cmp(&b.order));
    let blocks = blocks
        .iter()
        .map(|b| match &b.data {
            opennote_core::model::BlockData::Text(t) => t.markdown.to_string(),
            opennote_core::model::BlockData::Image(_) => "picture".to_owned(),
            opennote_core::model::BlockData::Table(t) => {
                let cells = t.rows.iter().flat_map(|r| r.cells.values());
                cells.map(|c| c.markdown.clone()).collect::<Vec<_>>().join(";")
            }
            _ => "other".to_owned(),
        })
        .collect();
    let entries = done.pages[0].report.entries.iter().map(|e| e.what.clone()).collect();
    (blocks, entries)
}

#[test]
fn deleted_text_and_comments_stay_out_of_the_text_and_are_reported() {
    let (blocks, report) = shown(
        "<text:tracked-changes><text:changed-region><text:deletion><office:change-info><dc:creator>Ann</dc:creator>\
         <dc:date>2026-01-01</dc:date></office:change-info><text:p>Old salary</text:p></text:deletion>\
         </text:changed-region><text:changed-region><text:insertion><office:change-info><dc:creator>Ann</dc:creator>\
         </office:change-info></text:insertion></text:changed-region></text:tracked-changes>\
         <text:p>The price<office:annotation><dc:creator>Bob</dc:creator><text:p>Too high?</text:p>\
         </office:annotation> is 5<office:annotation-end/>.</text:p>",
    );
    assert_eq!(blocks, ["The price is 5."]);
    assert!(report.contains(&"1 tracked deletion".to_owned()), "{report:?}");
    assert!(report.contains(&"1 comment".to_owned()), "{report:?}");
}

#[test]
fn text_boxes_and_lists_in_cells_keep_their_pictures_and_lines() {
    // LibreOffice puts a picture with a caption into a text box, and a picture tied to the page outside the text.
    let picture = r#"<draw:frame><draw:image xlink:href="Pictures/a.png"/></draw:frame>"#;
    let (blocks, _) = shown(&format!(
        "<text:p>See<draw:frame><draw:text-box><text:p>{picture}Figure 1</text:p><text:p>By Ann</text:p>\
         </draw:text-box></draw:frame></text:p>"
    ));
    assert!(blocks[0].starts_with("See\\\n![](asset:"), "{blocks:?}");
    assert!(blocks[0].ends_with(")Figure 1\\\nBy Ann"), "{blocks:?}");
    let (blocks, _) = shown(&format!("{picture}<text:p>Text</text:p>"));
    assert_eq!(blocks, ["picture", "Text"]);
    let (blocks, _) = shown(
        "<table:table><table:table-row><table:table-cell><text:p>To do</text:p><text:list>\
         <text:list-item><text:p>Milk</text:p></text:list-item><text:list-item><text:p>Eggs</text:p>\
         </text:list-item></text:list></table:table-cell></table:table-row></table:table>",
    );
    assert_eq!(blocks, ["To do\\\n\u{2022} Milk\\\n\u{2022} Eggs"]);
}

#[test]
fn a_file_with_a_password_is_refused_instead_of_coming_in_empty() {
    let manifest = r#"<manifest:manifest><manifest:file-entry manifest:full-path="content.xml">
        <manifest:encryption-data/></manifest:file-entry></manifest:manifest>"#;
    let refused = |parts: &[(&str, &[u8])]| {
        let mut parts = Parts::from_reader(Cursor::new(zip_bytes(parts))).expect("opens");
        let world = TestEnv::new();
        let done = convert_parts(&mut parts, "plan", &world.env());
        done.map(|_| ()).expect_err("refused").to_string()
    };
    let noise: &[u8] = &[7, 200, 9, 31, 4, 77, 250, 1];
    let error = refused(&[("content.xml", noise), ("META-INF/manifest.xml", manifest.as_bytes())]);
    assert!(error.contains("password"), "{error}");
    let error = refused(&[("content.xml", noise)]);
    assert!(error.contains("no text"), "{error}");
}

#[test]
fn wrappers_in_cells_and_text_boxes_keep_their_text() {
    let wrapped = "<text:section><text:p>In a section</text:p></text:section><text:table-of-content>\
                   <text:index-body><text:p>Contents</text:p></text:index-body></text:table-of-content>\
                   <text:list><text:list-header><text:p>Head</text:p></text:list-header></text:list>";
    let want = "In a section\\\nContents\\\nHead";
    let (blocks, _) = shown(&format!(
        "<table:table><table:table-row><table:table-cell>{wrapped}</table:table-cell></table:table-row></table:table>"
    ));
    assert_eq!(blocks, [want]);
    let (blocks, _) = shown(&format!(
        "<text:p><draw:frame><draw:text-box>{wrapped}</draw:text-box></draw:frame></text:p>"
    ));
    assert_eq!(blocks, [want]);
}

#[test]
fn a_nested_list_in_a_cell_is_numbered_as_the_list_around_it() {
    let root = super::super::xmltree::parse(
        r#"<table:table><table:table-row><table:table-cell><text:list text:style-name="L1"><text:list-item>
        <text:p>One</text:p><text:list><text:list-item><text:p>Inner</text:p></text:list-item></text:list>
        </text:list-item></text:list></table:table-cell></table:table-row></table:table>"#,
    );
    let mut styles = Styles::default();
    styles.ordered.insert("L1".to_owned(), true);
    let mut walker = Walker {
        styles: &styles,
        stats: Stats::default(),
        first_title: None,
    };
    let Block::Table { rows, .. } = walker.table(&root, false) else {
        panic!("a table");
    };
    assert_eq!(plain_text(&rows[0][0]).matches("1. ").count(), 2, "{rows:?}");
}

#[test]
fn comments_in_code_and_in_a_table_inside_a_table_stay_out() {
    let comment = "<office:annotation><text:p>Private</text:p></office:annotation>";
    let (blocks, report) = shown(&format!(
        "<text:p text:style-name=\"Preformatted_20_Text\">x = 1{comment}</text:p><table:table><table:table-row>\
         <table:table-cell><table:table><table:table-row><table:table-cell><text:p>in{comment}</text:p>\
         </table:table-cell></table:table-row></table:table></table:table-cell></table:table-row></table:table>"
    ));
    assert!(!blocks.join(" ").contains("Private"), "{blocks:?}");
    assert!(report.contains(&"2 comments".to_owned()), "{report:?}");
}
