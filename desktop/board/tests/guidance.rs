//! The Proposals and Guidance pages: one guidance record per proposal, answered from Proposals
//! and read in Guidance, a Project's own while one is open and every Project's otherwise.

mod support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::guidance::{Kind, UPGRADE_SAID, groups, unlisted};
use collie_desktop_board::shell::Page;
use collie_desktop_protocol::generated::GuidanceSuccessItem;
use rune::Runtime;
use serde_json::{Value, json};
use support::{flock_app, runtime, said, settle, tap};

fn item(over: Value) -> Value {
    let mut item = json!({
        "id": "p-1", "hash": "h-1", "project": "pay", "project_name": "Payments",
        "archived": false, "task": "t-refunds",
        "proposed": "Refunds over 500 EUR need a second approver",
        "rationale": "Refunds went out twice last week", "proposed_by": "chat",
        "proposed_at": "2026-12-01T09:00:00.000Z", "state": "pending",
        "text": null, "approver": null, "answered_at": null,
    });
    for (key, value) in over.as_object().unwrap() {
        item[key] = value.clone();
    }
    item
}

fn on(over: Value) -> Value {
    let mut on = json!({ "installation": "i-vm", "profile": "p-vm", "name": "vm",
        "guidance": [], "problem": null, "unreachable": false });
    for (key, value) in over.as_object().unwrap() {
        on[key] = value.clone();
    }
    on
}

const CHOSEN: &str = "Refunds over 500 EUR need a second approver from Finance";

fn listed() -> Value {
    json!([
        on(json!({ "guidance": [
            item(json!({})),
            item(json!({ "id": "p-2", "hash": "h-2", "proposed": "Never retry a failed settlement",
                "task": null, "state": "accepted", "text": CHOSEN, "approver": "operator",
                "answered_at": "2026-12-02T10:00:00.000Z" })),
            item(json!({ "id": "p-3", "hash": "h-3", "proposed": "Skip review on Fridays",
                "state": "rejected", "approver": "operator",
                "answered_at": "2026-12-02T11:00:00.000Z" })),
            item(json!({ "id": "p-4", "hash": "h-4", "project": "led", "project_name": "Ledger",
                "archived": true, "proposed": "Close the books on Fridays" })),
        ] })),
        on(
            json!({ "installation": "i-pc", "profile": "local", "name": "mk-pc",
            "problem": UPGRADE_SAID })
        ),
    ])
}

fn machines() -> Vec<GuidanceSuccessItem> {
    serde_json::from_value(listed()).unwrap()
}

fn ids(kind: Kind, scope: Option<(&str, &str)>) -> Vec<(String, Vec<String>)> {
    groups(&machines(), scope, kind)
        .into_iter()
        .map(|g| (g.title, g.entries.into_iter().map(|e| e.item.id).collect()))
        .collect()
}

#[test]
fn proposals_put_the_pending_first_and_keep_the_answered_and_an_archived_projects_own() {
    assert_eq!(
        ids(Kind::Proposals, None),
        [
            (
                "Payments".to_string(),
                vec!["p-1".to_string(), "p-2".into(), "p-3".into()]
            ),
            ("Ledger (archived)".to_string(), vec!["p-4".to_string()]),
        ]
    );
    assert_eq!(
        ids(Kind::Proposals, Some(("i-vm", "led"))),
        [("Ledger (archived)".to_string(), vec!["p-4".to_string()])]
    );
    assert!(
        ids(Kind::Proposals, Some(("i-pc", "pay"))).is_empty(),
        "the Machine is part of a Project's name"
    );
}

#[test]
fn guidance_is_only_what_was_accepted() {
    assert_eq!(
        ids(Kind::Guidance, None),
        [("Payments".to_string(), vec!["p-2".to_string()])]
    );
}

#[test]
fn a_machine_that_cannot_list_its_guidance_says_so() {
    assert_eq!(unlisted(&machines()), [format!("mk-pc: {UPGRADE_SAID}")]);
}

fn page(harness: &Harness<App>, open: Page) -> Runtime<App> {
    let mut app = flock_app(harness);
    app.open_page(open);
    let mut runtime = runtime(app);
    harness.fake.answer("guidance", Ok(listed()));
    settle(harness, &mut runtime);
    runtime
}

fn acted(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|mut one| {
            assert!(one["request"].is_string(), "each answer is its own request");
            one.as_object_mut().unwrap().remove("request");
            one
        })
        .collect()
}

#[test]
fn the_guidance_page_shows_exactly_the_accepted_wording_its_provenance_and_approver() {
    let harness = Harness::<App>::new();
    let mut runtime = page(&harness, Page::Guidance);
    assert_eq!(harness.fake.asked_of("guidance").len(), 1);
    runtime.frame_at(100.0);
    assert!(said(&runtime, CHOSEN));
    assert!(said(
        &runtime,
        "Edited from: Never retry a failed settlement"
    ));
    assert!(said(&runtime, "Why: Refunds went out twice last week"));
    assert!(said(&runtime, "Approved by operator"));
    assert!(
        !said(&runtime, "Skip review on Fridays"),
        "a rejected proposal is not guidance"
    );
    assert!(
        !said(&runtime, "Close the books on Fridays"),
        "nor is a pending one"
    );
}

#[test]
fn proposals_accept_edit_and_accept_and_reject_on_the_machine_that_keeps_them() {
    let harness = Harness::<App>::new();
    let mut runtime = page(&harness, Page::Proposals);
    let mut at = 100.0;
    runtime.frame_at(at);
    assert!(
        said(&runtime, "Close the books on Fridays"),
        "an archived Project's stays in view"
    );
    assert!(said(&runtime, "From Task t-refunds"));

    tap(&mut runtime, "proposal-p-4/proposal-accept", &mut at);
    assert_eq!(
        acted(&harness),
        [
            json!({ "installation": "i-vm", "action": { "_tag": "Confirm", "proposal": "p-4", "hash": "h-4" } })
        ]
    );
    harness.fake.answer("act", Ok(json!("Confirmed")));
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("guidance").len(), 2, "it reads again");

    tap(&mut runtime, "proposal-p-1/proposal-edit", &mut at);
    let editing = runtime
        .state
        .pages
        .guidance
        .editing
        .as_mut()
        .expect("the wording opens");
    assert_eq!(
        editing.text.text,
        "Refunds over 500 EUR need a second approver"
    );
    editing.text.replace_text(format!(" {CHOSEN} "));
    tap(&mut runtime, "guidance-edit-submit", &mut at);
    assert_eq!(
        acted(&harness)[1],
        json!({ "installation": "i-vm", "action": { "_tag": "Confirm", "proposal": "p-1", "hash": "h-1", "text": CHOSEN } })
    );
    harness.fake.answer(
        "act",
        Err(collie_desktop_board::calls::CallError(
            "ProposalRefused: not_pending".into(),
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert!(
        runtime.state.pages.guidance.editing.is_some(),
        "a refused edit keeps its wording to say why"
    );
    assert!(said(&runtime, "ProposalRefused: not_pending"));
    runtime.state.pages.guidance.editing = None;

    tap(&mut runtime, "proposal-p-1/proposal-reject", &mut at);
    assert_eq!(
        acted(&harness)[2],
        json!({ "installation": "i-vm", "action": { "_tag": "Decline", "proposal": "p-1", "hash": "h-1" } })
    );
}

#[test]
fn an_open_project_shows_its_own_proposals_only() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.nav.scope = Some(collie_desktop_board::board::model::Scope {
        installation: "i-vm".into(),
        id: "led".into(),
    });
    app.open_page(Page::Proposals);
    let mut runtime = runtime(app);
    harness.fake.answer("guidance", Ok(listed()));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "Close the books on Fridays"));
    assert!(!said(&runtime, "Refunds over 500 EUR"));
}
