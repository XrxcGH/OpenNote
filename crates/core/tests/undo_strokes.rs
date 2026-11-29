//! Undo all, then redo all, on a page of typed words and pen strokes in turn, through the real core on real files
//! (walk 12, T1-E03-8). Each stroke is its own undo step between the words, and its redo brings the stroke back.

mod real_core;

use std::sync::Arc;

use opennote_core::format::segment::encode_records;
use opennote_core::id::{BlockId, ClientId, Id, StrokeId};
use opennote_core::model::InkRecord;
use opennote_core::ops::resolve::{Edit, NewBlock, StrokeTxnMeta};
use opennote_core::testing::sample::sample_stroke;
use real_core::{page_json, Real};
use serde_json::{json, Value};

const TEXT: u128 = 1;
const LAYER: u128 = 2;

fn block(n: u128) -> BlockId {
    BlockId(Id::from_parts(1_800_000_000_000, n))
}

fn insert(n: u128, type_name: &str, data: Value) -> Edit {
    Edit::InsertBlock {
        block: NewBlock {
            id: block(n),
            type_name: type_name.into(),
            frame: None,
            data: data.as_object().cloned().unwrap(),
            fallback: None,
        },
        after: None,
        before: None,
    }
}

/// A stroke in the handwriting layer, with an ID of its own.
fn stroke(n: u128) -> Vec<u8> {
    let mut stroke = sample_stroke();
    stroke.id = StrokeId(Id::from_parts(1_800_000_000_000, 100 + n));
    stroke.block = block(LAYER);
    encode_records(&[InkRecord::Stroke(Arc::new(stroke))])
}

fn markdown(page: &Value) -> String {
    let blocks = page["blocks"].as_array().unwrap();
    let text = blocks.iter().find(|b| b["type"] == "text").unwrap();
    text["data"]["markdown"].as_str().unwrap_or_default().to_owned()
}

#[test]
fn undo_all_then_redo_all_brings_back_interleaved_words_and_strokes() {
    let mut real = Real::new();
    let handle = real.open();
    let setup = vec![
        insert(TEXT, "text", json!({ "markdown": "" })),
        insert(LAYER, "ink", json!({ "role": "layer" })),
    ];
    handle.apply(real.request(setup)).unwrap();
    let client = ClientId::parse("main-1").unwrap();
    let mut typed = String::new();
    for (n, word) in ["alpha", "bravo", "charlie"].iter().enumerate() {
        let at = u32::try_from(typed.len()).unwrap();
        typed.push_str(word);
        typed.push(' ');
        let splice = Edit::SpliceText {
            block: block(TEXT),
            at,
            del: String::new(),
            ins: format!("{word} "),
        };
        handle.apply(real.request(vec![splice])).unwrap();
        let meta = StrokeTxnMeta {
            page: real.page,
            client: client.clone(),
            client_seq: real.next_seq(),
            coalesce: None,
            ui: None,
            edits: Vec::new(),
        };
        handle.add_strokes(meta, &stroke(n as u128)).unwrap();
    }
    let strokes = |h: &opennote_core::session::page::PageHandle| h.read_strokes(None, None).strokes;
    assert_eq!(strokes(&handle), 3);
    let done = markdown(&page_json(&handle));
    for _ in 0..6 {
        assert!(handle.undo(&client).unwrap().is_some());
    }
    assert_eq!(strokes(&handle), 0, "undo all removes every stroke");
    assert_eq!(markdown(&page_json(&handle)), "", "and every word");
    for _ in 0..6 {
        assert!(handle.redo(&client).unwrap().is_some());
    }
    assert_eq!(strokes(&handle), 3, "redo all brings back every stroke");
    assert_eq!(markdown(&page_json(&handle)), done, "and every word");
}
