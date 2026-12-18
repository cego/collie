//! A notice from the core posted through a fake notifier, its click raising the window, and
//! the title bar's bell listing what was posted.

use crate::support;

use collie_desktop_board::App;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::notify::{Clicked, Notifier, deliver};
use collie_desktop_board::shell::Page;
use collie_desktop_protocol::client::Client;
use collie_desktop_protocol::rpc::{FromCore, Notice};
use rune::{Runtime, TextEdit};
use serde_json::json;
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use support::clock::FrameAt;
use support::{path_of, runtime, said, settle, tap};

#[derive(Default)]
struct Fake {
    posted: Mutex<Vec<(Notice, Clicked)>>,
}

impl Notifier for Fake {
    fn post(&self, notice: &Notice, clicked: Clicked) {
        self.posted.lock().unwrap().push((notice.clone(), clicked));
    }
}

#[test]
fn a_notice_is_posted_once_and_its_click_brings_the_window_forward() {
    let (core, notices) = channel();
    let asked = Notice {
        title: "Needs you".into(),
        body: "Release 0.119.0 asks a question".into(),
        silent: false,
    };
    core.send(asked.clone()).unwrap();
    drop(core);
    let fake = Fake::default();
    let raised: Arc<Mutex<Vec<Option<String>>>> = Arc::default();
    let raises = raised.clone();
    deliver(
        notices,
        &fake,
        move |token| raises.lock().unwrap().push(token),
        |_| {},
    );

    let posted = fake.posted.lock().unwrap();
    assert_eq!(posted.iter().map(|(n, _)| n).collect::<Vec<_>>(), [&asked]);
    assert!(
        raised.lock().unwrap().is_empty(),
        "nothing raised before a click"
    );
    (posted[0].1)(Some("xdg-token".into()));
    assert_eq!(*raised.lock().unwrap(), [Some("xdg-token".to_string())]);
}

/// A Client reading `frames` as the core's stdout, each a `Notify` the core sent.
fn core_saying(notices: &[Notice]) -> Client {
    let mut out = String::new();
    for notice in notices {
        out.push_str(&serde_json::to_string(&FromCore::Notify(notice.clone())).unwrap());
        out.push('\n');
    }
    Client::new(std::io::Cursor::new(out.into_bytes()), std::io::sink()).unwrap()
}

fn notice(title: &str, body: &str) -> Notice {
    Notice {
        title: title.into(),
        body: body.into(),
        silent: false,
    }
}

fn texts_in(runtime: &Runtime<App>, key: &str) -> Vec<String> {
    let Some(path) = path_of(runtime, key) else {
        return Vec::new();
    };
    runtime
        .elements()
        .into_iter()
        .filter(|e| e.path.starts_with(&format!("{path}/")))
        .filter_map(|e| e.text)
        .collect()
}

/// Two notices the core sent, heard by the board as the shell posts them.
fn heard_two() -> (Harness<App>, Runtime<App>) {
    let harness = Harness::<App>::new();
    let client = core_saying(&[
        notice("Plan ready", "Follow-up to #746"),
        notice("Needs you", "Release 0.119.0 asks a question"),
    ]);
    let core = harness.core.clone();
    deliver(
        client.notices().unwrap(),
        &Fake::default(),
        |_| {},
        move |notice| core.post(move |app: &mut App| app.notified(notice)),
    );
    let mut runtime = runtime(App::default());
    settle(&harness, &mut runtime);
    (harness, runtime)
}

#[test]
fn the_bell_lists_what_was_posted_newest_first_and_opening_it_clears_the_unseen_dot() {
    let (_harness, mut runtime) = heard_two();
    let mut at = 100.0;
    runtime.frame_at(at);
    assert!(path_of(&runtime, "bell-unseen").is_some(), "two unseen");
    tap(&mut runtime, "bell", &mut at);
    let listed = texts_in(&runtime, "bell-list");
    let first = listed.iter().position(|t| t == "Needs you");
    let second = listed.iter().position(|t| t == "Plan ready");
    assert!(
        matches!((first, second), (Some(a), Some(b)) if a < b),
        "newest first: {listed:?}"
    );
    assert!(said(&runtime, "Release 0.119.0 asks a question"));
    runtime.settle_all();
    runtime.frame_at(at);
    assert!(
        path_of(&runtime, "bell-unseen").is_none(),
        "seen once opened"
    );
}

#[test]
fn flooding_notices_keeps_only_the_latest_bounded_bell_history() {
    use collie_desktop_board::shell::titlebar::BELL_MAX;

    let mut app = App::default();
    for at in 0..(BELL_MAX + 50) {
        app.notified(notice(&format!("Parked {at}"), "A body"));
    }
    assert_eq!(app.nav.bell.posted.len(), BELL_MAX);
    assert_eq!(app.nav.bell.posted[0].0.title, "Parked 50");
    assert_eq!(
        app.nav.bell.posted.last().unwrap().0.title,
        format!("Parked {}", BELL_MAX + 49)
    );
}

#[test]
fn many_long_notices_keep_the_bell_list_under_the_bell_inside_the_window() {
    let mut app = App::default();
    let long = "Keep editorial game lists in Content parked: the build could not reach the \
                database after three tries, and its Heal waits on a human";
    for at in 0..24 {
        app.notified(notice(&format!("Parked {at}"), long));
    }
    let mut runtime = runtime(app);
    runtime.set_viewport((960.0, 720.0), 1.0);
    let mut at = 100.0;
    runtime.frame_at(at);
    tap(&mut runtime, "bell", &mut at);
    runtime.settle_all();
    runtime.frame_at(at);
    let elements = runtime.elements();
    let rect_of = |key: &str| {
        elements
            .iter()
            .find(|e| e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("no {key}"))
            .rect
    };
    let (bell, surface) = (rect_of("bell"), rect_of("bell-popover-content"));
    let right = |r: [f32; 4]| r[0] + r[2];
    assert!(
        right(surface) <= 960.0 && surface[1] + surface[3] <= 720.0,
        "the list at {surface:?} leaves the 960 x 720 window"
    );
    assert!(
        (right(surface) - right(bell)).abs() < 1.0,
        "the list ends at {} under a bell ending at {}",
        right(surface),
        right(bell)
    );
    let inside = format!(
        "{}/",
        elements
            .iter()
            .find(|e| e.key.as_deref() == Some("bell-popover-content"))
            .unwrap()
            .path
    );
    for e in elements
        .iter()
        .filter(|e| e.path.starts_with(&inside) && e.text.is_some())
    {
        assert!(
            right(e.rect) <= right(surface) + 0.5,
            "{:?} at {:?} runs past the list at {surface:?}",
            e.text,
            e.rect
        );
    }
}

/// Answers the Settings page's reads and returns where its Notifications section's top is drawn.
fn notifications_top(harness: &Harness<App>, runtime: &mut Runtime<App>, at: f64) -> f32 {
    harness
        .fake
        .push("flockSettings", Ok(json!({ "settings": {}, "synced": [] })));
    harness.fake.push("settings", Ok(json!({})));
    settle(harness, runtime);
    runtime.frame_at(at);
    runtime.settle_all();
    runtime.frame_at(at + 100.0);
    assert_eq!(runtime.state.nav.page, Page::Settings);
    runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("settings-Notifications"))
        .expect("the Notifications section")
        .rect[1]
}

fn choose_what_notifies(runtime: &mut Runtime<App>, at: &mut f64) {
    tap(runtime, "bell", at);
    tap(runtime, "bell-choose", at);
}

#[test]
fn choose_what_notifies_opens_settings_at_its_notifications_section() {
    let (harness, mut runtime) = heard_two();
    runtime.state.core = Some(harness.core.clone());
    let mut at = 100.0;
    choose_what_notifies(&mut runtime, &mut at);
    let top = notifications_top(&harness, &mut runtime, at);
    assert!(
        (0.0..200.0).contains(&top),
        "Notifications is scrolled to the top of the page, at {top}"
    );
}

#[test]
fn choose_what_notifies_clears_a_search_that_would_hide_notifications() {
    let (harness, mut runtime) = heard_two();
    runtime.state.core = Some(harness.core.clone());
    runtime.state.pages.settings.query = TextEdit::new("model");
    runtime.state.pages.settings.only_set = true;
    let mut at = 100.0;
    choose_what_notifies(&mut runtime, &mut at);
    let top = notifications_top(&harness, &mut runtime, at);
    assert!(
        (0.0..200.0).contains(&top),
        "Notifications is shown and scrolled to the top, at {top}"
    );
}

#[test]
fn a_reveal_the_failed_read_left_waiting_is_dropped_when_settings_is_opened_again() {
    let (harness, mut runtime) = heard_two();
    runtime.state.core = Some(harness.core.clone());
    let mut at = 100.0;
    choose_what_notifies(&mut runtime, &mut at);
    harness.fake.push(
        "flockSettings",
        Err(CallError("the core is not running.".into())),
    );
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.pages.settings.reveal, Some("Notifications"));
    runtime.state.open_page(Page::Board);
    runtime.state.open_page(Page::Settings);
    // The nav shows one section at a time, so the section the bell chose stays chosen; only
    // the scroll the failed read left waiting is dropped.
    notifications_top(&harness, &mut runtime, at + 200.0);
    assert_eq!(runtime.state.pages.settings.reveal, None);
}
