//! A Project's chat beside its board: each scope keeps its own conversation, draft and turn.

use collie_desktop_chat::chat::{self, scope_to};
use collie_desktop_chat::host::Done;
use collie_desktop_chat::window::Alone;
use collie_desktop_protocol::generated::{AguiEvent, Scope};
use rune::edit::TextEdit;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../fixtures/chat");

fn events(name: &str) -> Vec<AguiEvent> {
    std::fs::read_to_string(format!("{FIXTURES}/{name}.ndjson"))
        .unwrap()
        .lines()
        .filter_map(|line| {
            serde_json::from_str::<Value>(line)
                .unwrap()
                .get("event")
                .cloned()
        })
        .map(|event| serde_json::from_value(event).unwrap())
        .collect()
}

fn payments() -> Scope {
    Scope {
        installation: "inst-a".into(),
        id: "payments".into(),
        kind: None,
    }
}

type Asked = Arc<Mutex<Vec<(String, Value, Option<Done<Alone>>)>>>;

/// A chat whose core calls are held, to be answered when the test says.
fn chat_with(asked: &Asked) -> Alone {
    let mut alone = Alone::default();
    let (requests, streams) = (asked.clone(), asked.clone());
    alone.request = Some(Box::new(move |tag, payload, done| {
        requests
            .lock()
            .unwrap()
            .push((tag.into(), payload, Some(done)))
    }));
    alone.stream = Some(Box::new(move |tag, payload, _, _| {
        streams.lock().unwrap().push((tag.into(), payload, None));
        Box::new(|| {})
    }));
    alone
}

fn answer(alone: &mut Alone, asked: &Asked, tag: &str, value: Value) -> Value {
    let (payload, done) = {
        let mut asked = asked.lock().unwrap();
        let at = asked
            .iter()
            .position(|(t, _, done)| t == tag && done.is_some())
            .unwrap_or_else(|| panic!("no {tag} asked"));
        let (_, payload, done) = asked.remove(at);
        (payload, done.unwrap())
    };
    done(alone, Ok(value));
    payload
}

fn words(alone: &Alone) -> Vec<String> {
    alone
        .chat
        .transcript
        .messages
        .iter()
        .map(|m| m.text())
        .collect()
}

#[test]
fn each_scope_keeps_its_conversation_draft_and_late_reply() {
    let asked: Asked = Arc::default();
    let mut alone = chat_with(&asked);
    chat::open(&mut alone);
    answer(&mut alone, &asked, "transcript", json!([]));

    scope_to(&mut alone, Some(payments()), Some("Payments".into()));
    let read = answer(&mut alone, &asked, "transcript", json!([]));
    assert_eq!(
        read,
        json!({ "scope": { "installation": "inst-a", "id": "payments" } })
    );
    alone.chat.composer = TextEdit::new("refunds?");
    chat::send(&mut alone, false);
    let said = asked
        .lock()
        .unwrap()
        .iter()
        .find(|(tag, _, _)| tag == "say")
        .map(|(_, payload, _)| payload.clone())
        .expect("said");
    assert_eq!(said["scope"]["id"], "payments");
    alone.chat.composer = TextEdit::new("and chargebacks");

    scope_to(&mut alone, None, None);
    assert_eq!(alone.chat.key(), "");
    assert_eq!(alone.chat.composer.text, "");
    assert!(words(&alone).is_empty(), "{:?}", words(&alone));
    assert!(alone.chat.parked_running("inst-a:payments"));

    for event in events("say-text") {
        chat::heard(&mut alone, 1, Ok(event));
    }
    assert!(
        words(&alone).is_empty(),
        "the reply is Payments': {:?}",
        words(&alone)
    );

    scope_to(&mut alone, Some(payments()), Some("Payments".into()));
    assert_eq!(alone.chat.scope_name.as_deref(), Some("Payments"));
    assert_eq!(alone.chat.composer.text, "and chargebacks");
    assert_eq!(words(&alone).len(), 2, "{:?}", words(&alone));
    assert_eq!(words(&alone)[0], "refunds?");
    assert!(!alone.chat.transcript.running);
}

#[test]
fn a_scopes_conversation_read_late_lands_in_it_not_in_the_one_shown() {
    let asked: Asked = Arc::default();
    let mut alone = chat_with(&asked);
    chat::open(&mut alone);
    answer(&mut alone, &asked, "transcript", json!([]));

    scope_to(&mut alone, Some(payments()), Some("Payments".into()));
    scope_to(&mut alone, None, None);
    answer(
        &mut alone,
        &asked,
        "transcript",
        json!([{ "id": "u1", "role": "user", "parts": [{ "type": "text", "content": "payments only" }] }]),
    );
    assert!(words(&alone).is_empty(), "{:?}", words(&alone));

    scope_to(&mut alone, Some(payments()), Some("Payments".into()));
    assert_eq!(words(&alone), ["payments only"]);
}

fn saved(asked: &Asked) -> Vec<Value> {
    asked
        .lock()
        .unwrap()
        .iter()
        .filter(|(tag, _, _)| tag == "saveDraft")
        .map(|(_, payload, _)| payload.clone())
        .collect()
}

#[test]
fn each_scopes_draft_is_kept_by_the_core_and_comes_back_after_a_restart() {
    let asked: Asked = Arc::default();
    let mut alone = chat_with(&asked);
    chat::open(&mut alone);
    assert_eq!(answer(&mut alone, &asked, "draft", json!("")), json!({}));
    alone.chat.composer = TextEdit::new("flock words");
    chat::tick(&mut alone, 0.0);
    scope_to(&mut alone, Some(payments()), Some("Payments".into()));
    assert_eq!(
        answer(&mut alone, &asked, "draft", json!("")),
        json!({ "scope": { "installation": "inst-a", "id": "payments" } })
    );
    alone.chat.composer = TextEdit::new("payments words");
    scope_to(&mut alone, None, None);
    chat::tick(&mut alone, 0.0);
    assert_eq!(
        saved(&asked),
        [
            json!({ "text": "flock words" }),
            json!({ "text": "payments words", "scope": { "installation": "inst-a", "id": "payments" } }),
        ]
    );

    let asked: Asked = Arc::default();
    let mut again = chat_with(&asked);
    chat::open(&mut again);
    answer(&mut again, &asked, "draft", json!("flock words"));
    assert_eq!(again.chat.composer.text, "flock words");
    scope_to(&mut again, Some(payments()), Some("Payments".into()));
    answer(&mut again, &asked, "draft", json!("payments words"));
    assert_eq!(again.chat.composer.text, "payments words");
    scope_to(&mut again, None, None);
    assert_eq!(again.chat.composer.text, "flock words");
    assert!(saved(&asked).is_empty(), "{:?}", saved(&asked));
}
