//! The question the chat asks: its recommended option is preselected, and a typed message answers it.

use collie_desktop_chat::agui::{Message, Part, Role};
use collie_desktop_chat::attachments::Attached;
use collie_desktop_chat::chat;
use collie_desktop_chat::host::Done;
use collie_desktop_chat::window::Alone;
use rune::edit::TextEdit;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

type Asked = Arc<Mutex<Vec<(String, Value, Option<Done<Alone>>)>>>;

fn asking(options: &[&str]) -> (Alone, Asked, String) {
    let asked: Asked = Arc::default();
    let mut alone = Alone::default();
    let requests = asked.clone();
    alone.request = Some(Box::new(move |tag, payload, done| {
        requests
            .lock()
            .unwrap()
            .push((tag.into(), payload, Some(done)))
    }));
    let args = question_args(options, false);
    alone.chat.transcript.messages.push(asks("ask-1", &args));
    alone.chat.transcript.running = true;
    (alone, asked, args)
}

fn question_args(options: &[&str], multi_select: bool) -> String {
    json!({
        "questions": [{
            "question": "How should ticket 03 land?",
            "header": "Landing",
            "options": options.iter().map(|label| json!({ "label": label })).collect::<Vec<_>>(),
            "multiSelect": multi_select,
        }],
    })
    .to_string()
}

fn asks(id: &str, args: &str) -> Message {
    Message {
        id: format!("m-{id}"),
        role: Role::Assistant,
        parts: vec![Part::ToolCall {
            id: id.into(),
            name: "AskUserQuestion".into(),
            arguments: args.into(),
            output: None,
        }],
        about: None,
        open: None,
    }
}

fn tags(asked: &Asked) -> Vec<String> {
    asked
        .lock()
        .unwrap()
        .iter()
        .map(|(t, _, _)| t.clone())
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
    assert_eq!(tags(&asked), ["answer"]);
    let asked = asked.lock().unwrap();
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

#[test]
fn a_question_left_by_a_stopped_turn_does_not_take_a_later_turns_reply() {
    let (mut alone, asked, args) = asking(&["Merge as is", "Rebase first"]);
    alone.chat.transcript.messages.push(Message::user(
        "u2",
        vec![Part::Text("Something else".into())],
        None,
    ));
    alone.chat.composer = TextEdit::new("Keep going");
    chat::send(&mut alone, false);
    assert!(tags(&asked).is_empty(), "{:?}", tags(&asked));
    assert_eq!(alone.chat.queue.len(), 1, "queued behind the turn");

    alone.chat.transcript.messages.push(asks("ask-2", &args));
    alone.chat.composer = TextEdit::new("Rebase");
    chat::send(&mut alone, false);
    assert_eq!(tags(&asked), ["answer"]);
    assert_eq!(asked.lock().unwrap()[0].1["toolCallId"], "ask-2");
}

#[test]
fn a_typed_answer_with_a_file_attached_answers_and_keeps_the_file_for_a_later_message() {
    let (mut alone, asked, _) = asking(&["Merge as is", "Rebase first"]);
    let file = Attached {
        id: "a".into(),
        name: "notes.txt".into(),
        size: 10.0,
        media_type: "text/plain".into(),
    };
    alone.chat.attached = vec![file.clone()];
    alone.chat.composer = TextEdit::new("Rebase first");
    chat::send(&mut alone, false);
    assert_eq!(tags(&asked), ["answer"]);
    assert!(
        alone.chat.queue.is_empty(),
        "nothing queued behind the question"
    );
    assert_eq!(alone.chat.attached, vec![file]);
    assert_eq!(alone.chat.composer.text, "");
}

#[test]
fn a_multi_select_questions_lone_recommendation_is_selected_when_the_card_opens() {
    let (alone, _, _) = asking(&[]);
    let args = question_args(&["Lint", "Tests (Recommended)", "Docs"], true);
    assert_eq!(
        alone.chat.answers("ask-9", &args),
        Some(
            [(
                "How should ticket 03 land?".to_string(),
                "Tests (Recommended)".to_string()
            )]
            .into()
        )
    );
}

#[test]
fn a_typed_answer_the_core_refuses_comes_back_to_an_empty_composer_or_waits_to_be_sent_again() {
    let (mut alone, asked, _) = asking(&["Merge as is", "Rebase first"]);
    alone.chat.composer = TextEdit::new("Split it into two MRs");
    chat::send(&mut alone, false);
    let done = asked.lock().unwrap()[0].2.take().expect("answer asked");
    done(&mut alone, Err("core went away".into()));
    assert_eq!(alone.chat.composer.text, "Split it into two MRs");
    assert_eq!(alone.chat.failed.as_deref(), Some("core went away"));

    alone.chat.composer = TextEdit::new("Again");
    chat::send(&mut alone, false);
    alone.chat.composer = TextEdit::new("newer words");
    let done = asked.lock().unwrap()[1]
        .2
        .take()
        .expect("answer asked again");
    done(&mut alone, Err("core went away".into()));
    assert_eq!(alone.chat.composer.text, "newer words");

    chat::dismiss_failed(&mut alone);
    assert_eq!(alone.chat.failed, None);
    let n = alone.chat.unsent[0].n;
    chat::answer_again(&mut alone, n);
    assert_eq!(tags(&asked), ["answer", "answer", "answer"]);
    assert_eq!(
        asked.lock().unwrap()[2].1["answers"],
        json!({ "How should ticket 03 land?": "Again" })
    );
    assert_eq!(alone.chat.composer.text, "newer words");
}

#[test]
fn a_refused_answer_whose_question_has_closed_is_kept_and_not_sent_again() {
    let (mut alone, asked, _) = asking(&["Merge as is", "Rebase first"]);
    alone.chat.composer = TextEdit::new("Again");
    chat::send(&mut alone, false);
    alone.chat.composer = TextEdit::new("newer words");
    let done = asked.lock().unwrap()[0].2.take().expect("answer asked");
    done(&mut alone, Err("core went away".into()));
    alone.chat.transcript.running = false;

    let n = alone.chat.unsent[0].n;
    chat::answer_again(&mut alone, n);
    assert_eq!(tags(&asked), ["answer"]);
    assert_eq!(
        alone
            .chat
            .unsent
            .iter()
            .map(|u| u.typed.as_str())
            .collect::<Vec<_>>(),
        ["Again"]
    );

    let (_, _, args) = asking(&[]);
    alone
        .chat
        .transcript
        .messages
        .push(Message::user("u2", vec![Part::Text("Next".into())], None));
    alone.chat.transcript.messages.push(asks("ask-2", &args));
    alone.chat.transcript.running = true;
    alone.chat.composer = TextEdit::new("Answer to B");
    chat::send(&mut alone, false);
    assert_eq!(tags(&asked), ["answer", "answer"]);
    let held = |alone: &Alone| {
        alone
            .chat
            .unsent
            .iter()
            .map(|u| u.typed.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(held(&alone), ["Again"]);
    alone.chat.composer = TextEdit::new("newest words");
    let done = asked.lock().unwrap()[1].2.take().expect("B answered");
    done(&mut alone, Err("core went away".into()));
    assert_eq!(held(&alone), ["Again", "Answer to B"]);
}

#[test]
fn two_refused_answers_to_one_question_are_sent_again_or_discarded_one_at_a_time() {
    let (mut alone, asked, _) = asking(&["Merge as is", "Rebase first"]);
    for (i, typed) in ["First reply", "Second reply"].into_iter().enumerate() {
        alone.chat.composer = TextEdit::new(typed);
        chat::send(&mut alone, false);
        alone.chat.composer = TextEdit::new("newer words");
        let done = asked.lock().unwrap()[i].2.take().expect("answer asked");
        done(&mut alone, Err("core went away".into()));
    }
    let held = |alone: &Alone| {
        alone
            .chat
            .unsent
            .iter()
            .map(|u| u.typed.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(held(&alone), ["First reply", "Second reply"]);

    let second = alone.chat.unsent[1].n;
    chat::answer_again(&mut alone, second);
    assert_eq!(
        asked.lock().unwrap()[2].1["answers"],
        json!({ "How should ticket 03 land?": "Second reply" })
    );
    assert_eq!(held(&alone), ["First reply"]);

    let done = asked.lock().unwrap()[2].2.take().expect("answered again");
    alone.chat.composer = TextEdit::new("newer words");
    done(&mut alone, Err("core went away".into()));
    let first = alone.chat.unsent[0].n;
    chat::discard_unsent(&mut alone, first);
    assert_eq!(held(&alone), ["Second reply"]);
}

#[test]
fn the_first_checkbox_click_edits_the_preselected_recommendation() {
    let (mut alone, _, _) = asking(&[]);
    let args = question_args(&["Lint", "Tests (Recommended)", "Docs"], true);
    let question = "How should ticket 03 land?";
    chat::pick_option(&mut alone, "ask-9", &args, question, "Docs");
    assert_eq!(
        alone.chat.answers("ask-9", &args),
        Some(
            [(
                question.to_string(),
                "Tests (Recommended), Docs".to_string()
            )]
            .into()
        )
    );
    chat::pick_option(&mut alone, "ask-9", &args, question, "Tests (Recommended)");
    assert_eq!(
        alone.chat.answers("ask-9", &args),
        Some([(question.to_string(), "Docs".to_string())].into())
    );
}

#[test]
fn unchecking_the_preselected_recommendation_leaves_nothing_picked() {
    let (mut alone, _, _) = asking(&[]);
    let args = question_args(&["Lint", "Tests (Recommended)"], true);
    chat::pick_option(
        &mut alone,
        "ask-9",
        &args,
        "How should ticket 03 land?",
        "Tests (Recommended)",
    );
    assert_eq!(alone.chat.answers("ask-9", &args), None);
}

#[test]
fn an_escalation_is_answerable_between_turns_and_enter_picks_its_recommendation() {
    let (mut alone, asked, args) = asking(&["Review (Recommended)", "Wait"]);
    alone.chat.transcript.running = false;
    assert!(alone.chat.open_question().is_none());
    alone.chat.transcript.messages = vec![asks("escalation:vm:p-7", &args)];
    chat::send(&mut alone, false);
    assert_eq!(tags(&asked), ["answer"]);
    let asked = asked.lock().unwrap();
    assert_eq!(asked[0].1["toolCallId"], "escalation:vm:p-7");
    assert_eq!(
        asked[0].1["answers"]["How should ticket 03 land?"],
        "Review (Recommended)"
    );
}
