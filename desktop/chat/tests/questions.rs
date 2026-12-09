//! The question the chat asks: its recommended option is preselected, and a typed message answers it.

use collie_desktop_chat::agui::{Message, Part, Role};
use collie_desktop_chat::chat;
use collie_desktop_chat::window::Alone;
use rune::edit::TextEdit;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

type Asked = Arc<Mutex<Vec<(String, Value)>>>;

fn asking(options: &[&str]) -> (Alone, Asked, String) {
    let asked: Asked = Arc::default();
    let mut alone = Alone::default();
    let requests = asked.clone();
    alone.request = Some(Box::new(move |tag, payload, _| {
        requests.lock().unwrap().push((tag.into(), payload))
    }));
    let args = json!({
        "questions": [{
            "question": "How should ticket 03 land?",
            "header": "Landing",
            "options": options.iter().map(|label| json!({ "label": label })).collect::<Vec<_>>(),
        }],
    })
    .to_string();
    alone.chat.transcript.messages.push(Message {
        id: "m1".into(),
        role: Role::Assistant,
        parts: vec![Part::ToolCall {
            id: "ask-1".into(),
            name: "AskUserQuestion".into(),
            arguments: args.clone(),
            output: None,
        }],
        about: None,
    });
    alone.chat.transcript.running = true;
    (alone, asked, args)
}

fn tags(asked: &Asked) -> Vec<String> {
    asked
        .lock()
        .unwrap()
        .iter()
        .map(|(t, _)| t.clone())
        .collect()
}

#[test]
fn a_recommended_second_option_is_selected_when_the_card_opens_and_confirming_answers_it() {
    let (mut alone, asked, args) = asking(&["Merge as is", "Rebase first (Recommended)", "Wait"]);
    assert_eq!(
        alone.chat.answers("ask-1", &args),
        Some(
            [(
                "How should ticket 03 land?".to_string(),
                "Rebase first (Recommended)".to_string()
            )]
            .into()
        )
    );
    chat::send(&mut alone, false);
    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(asked[0].0, "answer");
    assert_eq!(
        asked[0].1["answers"],
        json!({ "How should ticket 03 land?": "Rebase first (Recommended)" })
    );
}

#[test]
fn a_question_with_no_recommended_option_opens_with_nothing_selected() {
    let (mut alone, asked, args) = asking(&["Merge as is", "Rebase first", "Wait"]);
    assert_eq!(alone.chat.answers("ask-1", &args), None);
    chat::send(&mut alone, false);
    assert!(tags(&asked).is_empty(), "{:?}", tags(&asked));
}

#[test]
fn a_message_sent_while_a_question_is_open_answers_it_in_the_humans_words_and_starts_no_turn() {
    let (mut alone, asked, _) = asking(&["Merge as is", "Rebase first (Recommended)"]);
    alone.chat.composer = TextEdit::new("Neither: split it into two MRs");
    chat::send(&mut alone, false);
    assert_eq!(tags(&asked), ["answer"]);
    assert_eq!(
        asked.lock().unwrap()[0].1["answers"],
        json!({ "How should ticket 03 land?": "Neither: split it into two MRs" })
    );
    assert!(
        alone.chat.queue.is_empty(),
        "nothing queued behind the question"
    );
    assert_eq!(alone.chat.composer.text, "");
}
