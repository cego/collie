//! A Project's About page: its description rendered and folded, edited in place, the Project
//! chat's proposed changes answered, read-only when archived, and an older host told to upgrade.

mod support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::about::{Line, UPGRADE_SAID, described, line_diff};
use collie_desktop_board::pages::clock::{Zone, epoch_ms};
use collie_desktop_board::shell::Page;
use collie_desktop_protocol::generated::{Capabilities, FlockItem};
use rune::{Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};
use support::{flock_app, path_of, runtime, said, settle, tap};

fn vm(message: Value) -> FlockItem {
    serde_json::from_value(
        json!({ "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
            "message": message }),
    )
    .unwrap()
}

fn project(id: &str, name: &str) -> Value {
    json!({ "installation": "i-vm", "id": id, "name": name,
        "starred": false, "archived": false, "tasks": 0.0, "needs": 0.0 })
}

fn board(projects: Vec<Value>) -> FlockItem {
    vm(
        json!({ "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
        "protocol": 5, "herds": [], "tasks": [], "seq": 1, "projects": projects }),
    )
}

fn payments(described_at: Option<&str>) -> FlockItem {
    let mut pay = project("pay", "Payments");
    if let Some(at) = described_at {
        pay["described_at"] = json!(at);
    }
    board(vec![pay, project("ref", "Refunds")])
}

fn scope(id: &str) -> collie_desktop_board::board::model::Scope {
    collie_desktop_board::board::model::Scope {
        installation: "i-vm".into(),
        id: id.into(),
    }
}

const NOW: &str = "Refunds over 500 EUR need one approver.";
const PROPOSED: &str = "Refunds over 500 EUR need two approvers.";

fn about(over: Value) -> Value {
    let mut about = json!({ "project": "pay", "name": "Payments", "archived": false,
        "description": { "text": format!("# Payments\n\n{NOW}\n"), "revision": 2,
            "at": "2026-12-01T09:30:00.000Z", "by": "mk" },
        "proposals": [] });
    for (key, value) in over.as_object().unwrap() {
        about[key] = value.clone();
    }
    about
}

fn capable() -> Value {
    json!({ "files": true, "artefacts": true, "faces": true, "projectDescription": true })
}

/// Payments open on the vm, its About opened from the board's toolbar and answered.
fn opened(harness: &Harness<App>, read: Value) -> (Runtime<App>, f64) {
    let mut app = flock_app(harness);
    app.board.clock = epoch_ms("2026-12-09T12:00:00.000Z");
    app.pages.about.zone = Some(Zone::fixed(3600));
    let mut pay = project("pay", "Payments");
    pay["archived"] = read["archived"].clone();
    app.apply(board(vec![pay, project("ref", "Refunds")]));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| app.open_scope(Some(scope("pay")), tx));
    let mut at = 2000.0;
    runtime.frame_at(at);
    tap(&mut runtime, "project-about", &mut at);
    harness.fake.answer("capabilities", Ok(capable()));
    settle(harness, &mut runtime);
    harness.fake.answer("projectAbout", Ok(read));
    settle(harness, &mut runtime);
    runtime.frame_at(at);
    (runtime, at)
}

fn acted(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|one| {
            assert_eq!(one["installation"], "i-vm");
            assert!(one["request"].is_string(), "each answer is its own request");
            one["action"].clone()
        })
        .collect()
}

fn shows(runtime: &Runtime<App>, key: &str) -> bool {
    path_of(runtime, key).is_some()
}

fn ctrl_enter(runtime: &mut Runtime<App>) {
    let ctrl = Mods {
        ctrl: true,
        ..Mods::default()
    };
    runtime.key(KeyEvent {
        key: Key::Enter,
        mods: ctrl,
    });
    runtime.frame(1.0);
}

fn typed(runtime: &mut Runtime<App>, words: &str) {
    runtime
        .state
        .pages
        .about
        .editor
        .as_mut()
        .expect("the editor is open")
        .text
        .replace_text(words.to_string());
}

/// A heading and then a list of so many items: one block each.
fn blocks(items: usize) -> String {
    let mut md = "# Payments\n\n".to_string();
    for n in 1..=items {
        md.push_str(&format!("- Goal {n}.\n"));
    }
    md
}

#[test]
fn the_scoped_boards_toolbar_opens_about_for_that_project() {
    let harness = Harness::<App>::new();
    let (runtime, _) = opened(&harness, about(json!({})));
    assert_eq!(runtime.state.nav.page, Page::About);
    assert_eq!(runtime.state.title(), "Payments About");
    assert_eq!(
        harness.fake.asked_of("capabilities"),
        [json!({ "installation": "i-vm" })]
    );
    assert_eq!(
        harness.fake.asked_of("projectAbout"),
        [json!({ "installation": "i-vm", "project": "pay" })]
    );
    assert!(said(&runtime, NOW));
    assert!(said(&runtime, "by mk"));
    assert!(said(
        &runtime,
        "The Project Manager and this Project's Runs read this."
    ));
}

#[test]
fn a_description_longer_than_22_blocks_folds_behind_show_all() {
    let harness = Harness::<App>::new();
    let long =
        json!({ "text": blocks(22), "revision": 1, "at": "2026-12-01T09:30:00.000Z", "by": "mk" });
    let (mut runtime, mut at) = opened(&harness, about(json!({ "description": long })));
    assert!(said(&runtime, "Goal 12."));
    assert!(!said(&runtime, "Goal 13."), "13 blocks are shown");
    assert!(said(&runtime, "Show all — 10 more lines"));

    tap(&mut runtime, "about-fold", &mut at);
    assert!(said(&runtime, "Goal 22."));
    assert!(said(&runtime, "Show less"));
}

#[test]
fn a_description_of_22_blocks_is_shown_whole() {
    let harness = Harness::<App>::new();
    let whole =
        json!({ "text": blocks(21), "revision": 1, "at": "2026-12-01T09:30:00.000Z", "by": "mk" });
    let (runtime, _) = opened(&harness, about(json!({ "description": whole })));
    assert!(said(&runtime, "Goal 21."));
    assert!(!shows(&runtime, "about-fold"));
}

#[test]
fn ctrl_enter_saves_the_edit_on_the_revision_it_opened_on_and_cancel_sends_nothing() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = opened(&harness, about(json!({})));

    tap(&mut runtime, "about-edit", &mut at);
    typed(&mut runtime, "# Payments\n\nCancelled words.");
    tap(&mut runtime, "about-cancel", &mut at);
    assert!(acted(&harness).is_empty(), "Cancel sends nothing");
    assert!(runtime.state.pages.about.editor.is_none());
    runtime.frame_at(at);
    assert!(said(&runtime, NOW));
    assert!(!said(&runtime, "Cancelled words."));

    tap(&mut runtime, "about-edit", &mut at);
    assert_eq!(
        runtime.state.pages.about.editor.as_ref().unwrap().text.text,
        format!("# Payments\n\n{NOW}\n"),
        "it opens on the description's own text"
    );
    typed(&mut runtime, "# Payments\n\nSaved words.");
    tap(&mut runtime, "about-text", &mut at);
    ctrl_enter(&mut runtime);
    assert_eq!(
        acted(&harness),
        [json!({ "_tag": "ProjectDescribe", "project": "pay",
            "text": "# Payments\n\nSaved words.", "base": 2 })]
    );
    harness
        .fake
        .answer("act", Ok(json!("Payments's description is at revision 3")));
    settle(&harness, &mut runtime);
    assert!(runtime.state.pages.about.editor.is_none());
    assert_eq!(
        harness.fake.asked_of("projectAbout").len(),
        2,
        "it reads again"
    );
}

#[test]
fn a_stale_save_keeps_the_typed_text_and_names_who_changed_it_and_when() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = opened(&harness, about(json!({})));
    tap(&mut runtime, "about-edit", &mut at);
    typed(&mut runtime, "# Payments\n\nMy words.");
    tap(&mut runtime, "about-save", &mut at);
    harness.fake.answer(
        "act",
        Err(CallError(
            "the description is at revision 3, not revision 2; nothing was written".into(),
        )),
    );
    settle(&harness, &mut runtime);
    let moved = json!({ "text": "# Payments\n\nRobin's words.", "revision": 3,
        "at": "2026-12-01T10:45:00.000Z", "by": "Robin" });
    harness
        .fake
        .answer("projectAbout", Ok(about(json!({ "description": moved }))));
    settle(&harness, &mut runtime);
    runtime.frame_at(at);

    let editor = runtime
        .state
        .pages
        .about
        .editor
        .as_ref()
        .expect("still open");
    assert_eq!(editor.text.text, "# Payments\n\nMy words.");
    assert!(said(
        &runtime,
        "Robin changed the description 1 Dec, 11:45 while you edited"
    ));
    assert!(said(&runtime, "nothing was written"));

    tap(&mut runtime, "about-save", &mut at);
    assert_eq!(
        acted(&harness)[1]["base"],
        3,
        "saving again, having been told, writes over their change"
    );
}

#[test]
fn a_pending_proposal_shows_its_diff_and_reason_above_the_description_and_is_answered() {
    let harness = Harness::<App>::new();
    let proposal = json!({ "id": "dp-1", "hash": "h-1",
        "text": format!("# Payments\n\n{PROPOSED}\n"), "base": 2,
        "rationale": "mk decided on two approvers today", "proposed_by": "chat",
        "proposed_at": "2026-12-01T11:00:00.000Z" });
    let (mut runtime, mut at) = opened(&harness, about(json!({ "proposals": [proposal] })));
    assert!(said(&runtime, &format!("− {NOW}")));
    assert!(said(&runtime, &format!("+ {PROPOSED}")));
    assert!(
        !said(&runtime, "− # Payments"),
        "an unchanged line is no change"
    );
    assert!(said(&runtime, "Why: mk decided on two approvers today"));
    assert!(said(&runtime, "It never changes the description itself."));
    let y = |key: &str| {
        let path = path_of(&runtime, key).unwrap();
        runtime.find(&path).unwrap().1
    };
    assert!(y("about-proposal-dp-1") < y("about-description"));

    tap(&mut runtime, "about-accept", &mut at);
    assert_eq!(
        acted(&harness)[0],
        json!({ "_tag": "Confirm", "proposal": "dp-1", "hash": "h-1" })
    );
    harness.fake.answer("act", Ok(json!("Confirmed")));
    settle(&harness, &mut runtime);
    harness.fake.answer(
        "projectAbout",
        Ok(about(json!({ "proposals": [proposal] }))),
    );
    settle(&harness, &mut runtime);

    tap(&mut runtime, "about-edit-first", &mut at);
    assert_eq!(
        runtime.state.pages.about.editor.as_ref().unwrap().text.text,
        format!("# Payments\n\n{PROPOSED}\n"),
        "the editor opens on the proposed text"
    );
    typed(
        &mut runtime,
        "# Payments\n\nRefunds over 500 EUR need two approvers from Finance.",
    );
    tap(&mut runtime, "about-save", &mut at);
    assert_eq!(
        acted(&harness)[1],
        json!({ "_tag": "Confirm", "proposal": "dp-1", "hash": "h-1",
            "text": "# Payments\n\nRefunds over 500 EUR need two approvers from Finance." })
    );
    harness
        .fake
        .answer("act", Err(CallError("stale_base".into())));
    settle(&harness, &mut runtime);
    let moved = json!({ "text": format!("# Payments\n\n{NOW}\nRobin's line.\n"), "revision": 3,
        "at": "2025-12-01T10:45:00.000Z", "by": "Robin" });
    harness.fake.answer(
        "projectAbout",
        Ok(about(
            json!({ "description": moved, "proposals": [proposal] }),
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert!(said(&runtime, "The proposal stays open"));
    tap(&mut runtime, "about-save", &mut at);
    assert_eq!(
        acted(&harness)[2],
        json!({ "_tag": "ProjectDescribe", "project": "pay", "base": 3,
            "text": "# Payments\n\nRefunds over 500 EUR need two approvers from Finance." }),
        "a stale proposal's edit is saved as the description, on the revision that moved"
    );
    harness.fake.answer("act", Ok(json!("described")));
    settle(&harness, &mut runtime);
    harness.fake.answer(
        "projectAbout",
        Ok(about(
            json!({ "description": moved, "proposals": [proposal] }),
        )),
    );
    settle(&harness, &mut runtime);

    tap(&mut runtime, "about-dismiss", &mut at);
    assert_eq!(
        acted(&harness)[3],
        json!({ "_tag": "Decline", "proposal": "dp-1", "hash": "h-1" })
    );
}

#[test]
fn an_archived_projects_about_is_read_only_and_still_rendered() {
    let harness = Harness::<App>::new();
    let proposal = json!({ "id": "dp-1", "hash": "h-1", "text": PROPOSED, "base": 2,
        "rationale": "why", "proposed_by": "chat", "proposed_at": "2026-12-01T11:00:00.000Z" });
    let (runtime, _) = opened(
        &harness,
        about(json!({ "archived": true, "proposals": [proposal] })),
    );
    assert!(said(&runtime, NOW));
    for key in [
        "about-edit",
        "about-accept",
        "about-edit-first",
        "about-dismiss",
    ] {
        assert!(!shows(&runtime, key), "{key} is not offered");
    }
}

#[test]
fn an_empty_description_offers_to_write_one_on_revision_0() {
    let harness = Harness::<App>::new();
    let mut read = about(json!({}));
    read.as_object_mut().unwrap().remove("description");
    let (mut runtime, mut at) = opened(&harness, read);
    tap(&mut runtime, "about-write", &mut at);
    typed(&mut runtime, "# Payments");
    tap(&mut runtime, "about-save", &mut at);
    assert_eq!(
        acted(&harness),
        [json!({ "_tag": "ProjectDescribe", "project": "pay", "text": "# Payments", "base": 0 })]
    );
}

#[test]
fn capabilities_without_project_description_read_as_false_and_about_asks_for_an_upgrade() {
    let old: Capabilities =
        serde_json::from_value(json!({ "files": true, "artefacts": true, "faces": true })).unwrap();
    assert!(!described(&old));
    let new: Capabilities = serde_json::from_value(capable()).unwrap();
    assert!(described(&new));

    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(payments(None));
    app.nav.scope = Some(collie_desktop_board::board::model::Scope {
        installation: "i-vm".into(),
        id: "pay".into(),
    });
    app.open_page(Page::About);
    let mut runtime = runtime(app);
    harness.fake.answer(
        "capabilities",
        Ok(json!({ "files": true, "artefacts": true, "faces": true })),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, UPGRADE_SAID));
    assert!(harness.fake.asked_of("projectAbout").is_empty());
}

#[test]
fn an_open_about_reads_again_when_the_board_says_the_description_changed() {
    let harness = Harness::<App>::new();
    let (mut runtime, _) = opened(&harness, about(json!({})));
    runtime.state.apply(payments(None));
    assert_eq!(harness.fake.asked_of("projectAbout").len(), 1);
    runtime
        .state
        .apply(payments(Some("2026-12-01T12:00:00.000Z")));
    assert_eq!(harness.fake.asked_of("projectAbout").len(), 2);
}

#[test]
fn a_line_diff_keeps_what_both_share_and_says_what_went_and_came() {
    assert_eq!(
        line_diff("a\nb\nc\nd", "a\nx\nc\nd\ne"),
        [
            Line::Kept("a".into()),
            Line::Removed("b".into()),
            Line::Added("x".into()),
            Line::Kept("c".into()),
            Line::Kept("d".into()),
            Line::Added("e".into()),
        ]
    );
}

#[test]
fn a_read_answered_late_is_not_shown_on_another_projects_about() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(payments(None));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| app.open_scope(Some(scope("pay")), tx));
    runtime.update(|app, _| app.open_page(Page::About));
    harness.fake.answer("capabilities", Ok(capable()));
    settle(&harness, &mut runtime);
    runtime.update(|app, tx| app.open_scope(Some(scope("ref")), tx));
    runtime.update(|app, _| app.open_page(Page::About));
    harness.fake.answer("capabilities", Ok(capable()));
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("projectAbout").len(), 2);

    harness.fake.answer("projectAbout", Ok(about(json!({}))));
    settle(&harness, &mut runtime);
    assert!(
        runtime.state.pages.about.read.is_none(),
        "Payments' description is not Refunds'"
    );
    let refunds =
        json!({ "text": "# Refunds", "revision": 7, "at": "2025-12-01T09:30:00.000Z", "by": "mk" });
    harness.fake.answer(
        "projectAbout",
        Ok(about(
            json!({ "project": "ref", "name": "Refunds", "description": refunds }),
        )),
    );
    settle(&harness, &mut runtime);
    let read = runtime
        .state
        .pages
        .about
        .read
        .as_ref()
        .expect("Refunds' own");
    assert_eq!(read.project, "ref");
}

#[test]
fn a_save_answered_after_the_editor_was_reopened_leaves_the_new_editor_open() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = opened(&harness, about(json!({})));
    let reopened = |runtime: &mut Runtime<App>, at: &mut f64, words: &str| {
        tap(runtime, "about-edit", at);
        typed(runtime, words);
        tap(runtime, "about-save", at);
        tap(runtime, "about-cancel", at);
        tap(runtime, "about-edit", at);
        typed(runtime, "# Payments\n\nNewer words.");
    };
    reopened(&mut runtime, &mut at, "# Payments\n\nFirst words.");
    assert!(harness.fake.answer("act", Ok(json!("described"))));
    settle(&harness, &mut runtime);
    let editor = runtime.state.pages.about.editor.as_ref();
    assert_eq!(
        editor
            .expect("an earlier save's answer leaves it open")
            .text
            .text,
        "# Payments\n\nNewer words."
    );

    tap(&mut runtime, "about-cancel", &mut at);
    reopened(&mut runtime, &mut at, "# Payments\n\nSecond words.");
    assert!(
        harness
            .fake
            .answer("act", Err(CallError("stale_base".into())))
    );
    settle(&harness, &mut runtime);
    let editor = runtime
        .state
        .pages
        .about
        .editor
        .as_ref()
        .expect("still open");
    assert!(
        editor.refused.is_none(),
        "an earlier save's refusal is not this editor's"
    );
}

#[test]
fn an_about_whose_project_is_archived_while_open_stops_offering_edits() {
    let harness = Harness::<App>::new();
    let proposal = json!({ "id": "dp-1", "hash": "h-1", "text": PROPOSED, "base": 2,
        "rationale": "why", "proposed_by": "chat", "proposed_at": "2025-12-01T11:00:00.000Z" });
    let (mut runtime, mut at) = opened(&harness, about(json!({ "proposals": [proposal] })));
    assert!(shows(&runtime, "about-accept"));
    tap(&mut runtime, "about-edit", &mut at);
    typed(&mut runtime, "# Payments\n\nTyped before the archive.");

    let mut archived = project("pay", "Payments");
    archived["archived"] = json!(true);
    runtime.state.apply(vm(
        json!({ "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
        "protocol": 5, "herds": [], "tasks": [], "seq": 2, "projects": [archived] }),
    ));
    runtime.invalidate();
    runtime.frame_at(at);
    for key in ["about-text", "about-save", "about-edit", "about-accept"] {
        assert!(!shows(&runtime, key), "{key} is not offered");
    }
    assert!(said(&runtime, NOW));
    runtime.update(|app, _| app.save_description());
    assert!(
        acted(&harness).is_empty(),
        "nothing is saved to an archived Project"
    );
}

#[test]
fn a_folded_description_keeps_its_reference_links() {
    let harness = Harness::<App>::new();
    let text = format!(
        "See [the roadmap][roadmap].\n\n{}\n[roadmap]: https://example.com/roadmap\n",
        blocks(22)
    );
    let long = json!({ "text": text, "revision": 1, "at": "2025-12-01T09:30:00.000Z", "by": "mk" });
    let (runtime, _) = opened(&harness, about(json!({ "description": long })));
    assert!(said(&runtime, "Show all —"));
    assert!(said(&runtime, "the roadmap"));
    assert!(
        !said(&runtime, "[the roadmap]"),
        "the link is drawn as a link"
    );
}

#[test]
fn a_capabilities_read_that_fails_says_why_and_not_to_upgrade() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(payments(None));
    app.nav.scope = Some(scope("pay"));
    app.open_page(Page::About);
    let mut runtime = runtime(app);
    harness.fake.answer(
        "capabilities",
        Err(CallError("vm's connection closed".into())),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    runtime.frame_at(5000.0);
    assert!(said(&runtime, "vm's connection closed"));
    assert!(!said(&runtime, UPGRADE_SAID));
    assert!(!said(&runtime, "Reading the description"));
}

#[test]
fn a_diff_too_large_to_compare_line_by_line_is_shown_replaced_whole() {
    let lines = |first: &str, last: &str| {
        let mut all = vec![first.to_string()];
        all.extend((0..1000).map(|n| format!("line {n}")));
        all.push(last.into());
        all.join("\n")
    };
    let diff = line_diff(&lines("was", "was"), &lines("now", "now"));
    assert_eq!(diff.len(), 2004);
    assert!(diff[..1002].iter().all(|l| matches!(l, Line::Removed(_))));
    assert!(diff[1002..].iter().all(|l| matches!(l, Line::Added(_))));
}

#[test]
fn a_proposal_answered_elsewhere_while_edited_keeps_the_text_and_is_not_saved() {
    let harness = Harness::<App>::new();
    let proposal = json!({ "id": "dp-1", "hash": "h-1", "text": PROPOSED, "base": 2,
        "rationale": "why", "proposed_by": "chat", "proposed_at": "2026-12-01T11:00:00.000Z" });
    let (mut runtime, mut at) = opened(&harness, about(json!({ "proposals": [proposal] })));
    tap(&mut runtime, "about-edit-first", &mut at);
    typed(&mut runtime, "My words for it.");
    tap(&mut runtime, "about-save", &mut at);
    harness.fake.answer(
        "act",
        Err(CallError("proposal dp-1 is no longer pending".into())),
    );
    settle(&harness, &mut runtime);
    harness.fake.answer("projectAbout", Ok(about(json!({}))));
    settle(&harness, &mut runtime);
    runtime.frame_at(at);

    let editor = runtime
        .state
        .pages
        .about
        .editor
        .as_ref()
        .expect("still open");
    assert_eq!(editor.text.text, "My words for it.");
    assert!(said(&runtime, "already answered"));
    assert!(!shows(&runtime, "about-save"), "it cannot be saved");
    runtime.update(|app, _| app.save_description());
    assert_eq!(acted(&harness).len(), 1, "nothing more is sent");
}

#[test]
fn a_project_restored_after_a_read_said_archived_offers_its_edit_again() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = opened(&harness, about(json!({})));
    tap(&mut runtime, "about-edit", &mut at);
    typed(&mut runtime, "# Payments\n\nTyped before the archive.");
    let snapshot = |seq: u32, archived: bool| {
        let mut pay = project("pay", "Payments");
        pay["archived"] = json!(archived);
        pay["described_at"] = json!("2026-12-02T09:00:00.000Z");
        vm(
            json!({ "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": [], "seq": seq, "projects": [pay] }),
        )
    };
    runtime.state.apply(snapshot(2, true));
    harness
        .fake
        .answer("projectAbout", Ok(about(json!({ "archived": true }))));
    settle(&harness, &mut runtime);
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(!shows(&runtime, "about-text"));

    runtime.state.apply(snapshot(3, false));
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(
        shows(&runtime, "about-save"),
        "restored, it can be edited again"
    );
    assert_eq!(
        runtime.state.pages.about.editor.as_ref().unwrap().text.text,
        "# Payments\n\nTyped before the archive."
    );
}

#[test]
fn an_archive_the_read_says_before_the_board_does_makes_about_read_only_until_restored() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = opened(&harness, about(json!({})));
    tap(&mut runtime, "about-edit", &mut at);
    typed(&mut runtime, "# Payments\n\nTyped before the archive.");
    let snapshot = |seq: u32, archived: bool| {
        let mut pay = project("pay", "Payments");
        pay["archived"] = json!(archived);
        pay["described_at"] = json!("2026-12-02T09:00:00.000Z");
        vm(
            json!({ "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": [], "seq": seq, "projects": [pay] }),
        )
    };
    runtime.state.apply(snapshot(2, false));
    harness
        .fake
        .answer("projectAbout", Ok(about(json!({ "archived": true }))));
    settle(&harness, &mut runtime);
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(
        !shows(&runtime, "about-save"),
        "the host said archived first"
    );
    runtime.update(|app, _| app.save_description());
    assert!(acted(&harness).is_empty(), "nothing is saved to it");

    runtime.state.apply(snapshot(3, true));
    runtime.state.apply(snapshot(4, false));
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(
        shows(&runtime, "about-save"),
        "restored, it can be edited again"
    );
}

#[test]
fn a_read_asked_before_an_archive_or_restore_does_not_undo_it() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = opened(&harness, about(json!({})));
    tap(&mut runtime, "about-edit", &mut at);
    typed(&mut runtime, "# Payments\n\nKept across both.");
    let snapshot = |seq: u32, archived: bool, described_at: &str| {
        let mut pay = project("pay", "Payments");
        pay["archived"] = json!(archived);
        pay["described_at"] = json!(described_at);
        vm(
            json!({ "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": [], "seq": seq, "projects": [pay] }),
        )
    };
    let frame = |runtime: &mut Runtime<App>| {
        runtime.invalidate();
        runtime.frame_at(at);
    };

    runtime
        .state
        .apply(snapshot(2, false, "2026-12-02T09:00:00.000Z"));
    runtime
        .state
        .apply(snapshot(3, true, "2026-12-02T09:00:00.000Z"));
    harness
        .fake
        .answer("projectAbout", Ok(about(json!({ "archived": false }))));
    settle(&harness, &mut runtime);
    frame(&mut runtime);
    assert!(
        !shows(&runtime, "about-save"),
        "a reply from before the archive"
    );
    runtime.update(|app, _| app.save_description());
    assert!(acted(&harness).is_empty(), "nothing is saved to it");

    runtime
        .state
        .apply(snapshot(4, true, "2026-12-03T09:00:00.000Z"));
    runtime
        .state
        .apply(snapshot(5, false, "2026-12-03T09:00:00.000Z"));
    for _ in 0..2 {
        harness
            .fake
            .answer("projectAbout", Ok(about(json!({ "archived": true }))));
    }
    settle(&harness, &mut runtime);
    frame(&mut runtime);
    assert!(
        shows(&runtime, "about-save"),
        "a reply from before the restore"
    );
    assert_eq!(
        runtime.state.pages.about.editor.as_ref().unwrap().text.text,
        "# Payments\n\nKept across both."
    );
}

fn undescribed() -> Value {
    let mut read = about(json!({}));
    read.as_object_mut().unwrap().remove("description");
    read
}

const OVERVIEW: &str = "# Payments v2\n\nOne ledger for every refund.";

#[test]
fn an_empty_about_lists_each_source_and_taking_one_fills_the_editor_and_its_save_names_it() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = opened(&harness, undescribed());
    assert_eq!(
        harness.fake.asked_of("projectDescriptionSources"),
        [json!({ "installation": "i-vm", "project": "pay" })]
    );
    harness.fake.answer(
        "projectDescriptionSources",
        Ok(json!({ "sources": [
            { "kind": "linear", "name": "Payments v2", "source": "linear:Payments v2",
                "text": OVERVIEW },
            { "kind": "readme", "name": "payments", "source": "readme:payments",
                "reason": "there is no README.md in /work/payments" },
        ] })),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    at += 1000.0;
    runtime.frame_at(at);
    assert!(said(&runtime, "Use the Linear project's description"));
    assert!(said(
        &runtime,
        "README.md from payments cannot be read: there is no README.md in /work/payments"
    ));
    assert!(
        !shows(&runtime, "about-use-readme"),
        "an unreadable source is not offered"
    );

    tap(&mut runtime, "about-use-linear", &mut at);
    assert_eq!(
        runtime.state.pages.about.editor.as_ref().unwrap().text.text,
        OVERVIEW
    );
    assert!(said(
        &runtime,
        "Filled from the Linear project Payments v2. Nothing is saved until you save."
    ));
    assert!(acted(&harness).is_empty(), "taking a source sends nothing");

    tap(&mut runtime, "about-save", &mut at);
    assert_eq!(
        acted(&harness),
        [
            json!({ "_tag": "ProjectDescribe", "project": "pay", "text": OVERVIEW, "base": 0,
            "source": "linear:Payments v2" })
        ]
    );
}

#[test]
fn the_editors_footer_offers_the_readable_sources_too() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = opened(&harness, undescribed());
    harness.fake.answer(
        "projectDescriptionSources",
        Ok(json!({ "sources": [
            { "kind": "readme", "name": "payments", "source": "readme:payments",
                "text": "# Payments\n\nFrom the README." },
        ] })),
    );
    settle(&harness, &mut runtime);
    tap(&mut runtime, "about-write", &mut at);
    typed(&mut runtime, "My own start.");
    tap(&mut runtime, "about-footer-use-readme", &mut at);
    assert_eq!(
        runtime.state.pages.about.editor.as_ref().unwrap().text.text,
        "# Payments\n\nFrom the README."
    );
    assert!(said(
        &runtime,
        "Filled from README.md in payments. Nothing is saved until you save."
    ));
    tap(&mut runtime, "about-save", &mut at);
    assert_eq!(acted(&harness)[0]["source"], "readme:payments");
}

#[test]
fn a_description_saved_from_a_source_shows_its_tag_beside_the_author() {
    let harness = Harness::<App>::new();
    let from = json!({ "text": "# Payments", "revision": 1, "at": "2026-12-01T09:30:00.000Z",
        "by": "mk", "source": "readme:payments" });
    let (runtime, _) = opened(&harness, about(json!({ "description": from })));
    assert!(said(&runtime, "from README.md"));
    assert!(shows(&runtime, "about-source"));
    assert!(
        harness
            .fake
            .asked_of("projectDescriptionSources")
            .is_empty(),
        "a described Project reads no sources"
    );

    let harness = Harness::<App>::new();
    let (runtime, _) = opened(&harness, about(json!({})));
    assert!(!shows(&runtime, "about-source"));
}
