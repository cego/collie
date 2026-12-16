//! The Guidance page: one guidance record per proposal, the waiting ones answered first and the
//! approved ones read after, a Project's own while one is open and every Project's otherwise.

use crate::support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::guidance::{UPGRADE_SAID, entries, unlisted};
use collie_desktop_board::shell::Page;
use collie_desktop_protocol::generated::GuidanceSuccessItem;
use rune::Runtime;
use serde_json::{Value, json};
use support::{flock_app, path_of, runtime, said, settle, tap, tap_label};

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

fn ids(scope: Option<(&str, &str)>) -> Vec<(String, String)> {
    entries(&machines(), scope)
        .into_iter()
        .map(|e| (e.project, e.item.id))
        .collect()
}

#[test]
fn the_pending_come_first_and_an_archived_projects_own_stay() {
    let both = |project: &str, id: &str| (project.to_string(), id.to_string());
    assert_eq!(
        ids(None),
        [
            both("Payments", "p-1"),
            both("Ledger (archived)", "p-4"),
            both("Payments", "p-2"),
            both("Payments", "p-3"),
        ]
    );
    assert_eq!(
        ids(Some(("i-vm", "led"))),
        [both("Ledger (archived)", "p-4")]
    );
    assert!(
        ids(Some(("i-pc", "pay"))).is_empty(),
        "the Machine is part of a Project's name"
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
    drawn_in(&runtime, "guidance-p-2", "Proposed by chat");
    assert!(path_of(&runtime, "guidance/guidance-p-2").is_some());
    assert!(
        path_of(&runtime, "guidance/guidance-p-3").is_none(),
        "a rejected proposal is not guidance"
    );
    assert!(
        path_of(&runtime, "guidance/guidance-p-4").is_none(),
        "nor is a pending one"
    );
}

#[test]
fn proposals_accept_in_my_words_and_reject_on_the_machine_that_keeps_them() {
    let harness = Harness::<App>::new();
    let mut runtime = page(&harness, Page::Guidance);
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
    tap(&mut runtime, "guidance-edit-text", &mut at);
    runtime.paste("Change after submission");
    runtime.frame_at(at);
    let editing = runtime.state.pages.guidance.editing.as_ref().unwrap();
    assert_eq!(editing.text.text, format!(" {CHOSEN} "));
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
    tap(&mut runtime, "guidance-edit-text", &mut at);
    runtime.paste("Try again");
    runtime.frame_at(at);
    let editing = runtime.state.pages.guidance.editing.as_ref().unwrap();
    assert!(editing.text.text.contains("Try again"));
    runtime.state.pages.guidance.editing = None;

    tap(&mut runtime, "proposal-p-1/proposal-reject", &mut at);
    assert_eq!(
        acted(&harness)[2],
        json!({ "installation": "i-vm", "action": { "_tag": "Decline", "proposal": "p-1", "hash": "h-1" } })
    );
}

#[test]
fn a_projects_guidance_shows_its_own_proposals_only() {
    let harness = Harness::<App>::new();
    let mut runtime = runtime(flock_app(&harness));
    runtime.update(|app, tx| app.open_guidance(ledger(), tx));
    harness.fake.answer("guidance", Ok(listed()));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "Close the books on Fridays"));
    assert!(!said(&runtime, "Refunds over 500 EUR"));
}

const LEDGER: &str = "Close the books on Fridays";

/// Payments' accepted guidance, and Ledger's.
fn both() -> Value {
    json!([on(json!({ "guidance": [
        item(json!({ "id": "p-2", "hash": "h-2", "state": "accepted", "text": CHOSEN,
            "approver": "operator", "answered_at": "2026-12-02T10:00:00.000Z" })),
        item(json!({ "id": "p-5", "hash": "h-5", "project": "led", "project_name": "Ledger",
            "proposed": LEDGER, "state": "accepted", "text": LEDGER, "approver": "operator",
            "answered_at": "2026-12-02T11:00:00.000Z" })),
    ] }))])
}

/// The refunds Task, at home in `project` on the vm.
fn refunds_in(project: &str) -> Value {
    json!({ "id": "t-refunds", "name": "Handle duplicate refunds", "project": "content",
        "state": "active", "steps": [], "sentence": "Handle duplicate refunds is under way.",
        "age": "5m", "drift": null, "held": null, "heldBy": null, "decision": null,
        "agents": [], "children": [], "mr": null, "branch": null, "disposition": null,
        "landed": false, "ended": null, "mrState": null, "planReady": false, "offer": null,
        "run": "r-refunds", "runs": ["r-refunds"], "at": 0.0,
        "projectId": { "installation": "i-vm", "id": project } })
}

fn vm(message: Value) -> collie_desktop_protocol::generated::FlockItem {
    serde_json::from_value(
        json!({ "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
            "message": message }),
    )
    .unwrap()
}

fn payments() -> collie_desktop_board::board::model::Scope {
    collie_desktop_board::board::model::Scope {
        installation: "i-vm".into(),
        id: "pay".into(),
    }
}

fn ledger() -> collie_desktop_board::board::model::Scope {
    collie_desktop_board::board::model::Scope {
        installation: "i-vm".into(),
        id: "led".into(),
    }
}

fn projects_with(tasks: Value) -> collie_desktop_protocol::generated::FlockItem {
    let project = |id: &str, name: &str| {
        json!({ "installation": "i-vm", "id": id, "name": name, "starred": false,
            "archived": false, "tasks": 1.0, "needs": 0.0 })
    };
    vm(
        json!({ "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
        "protocol": 5, "herds": [], "tasks": tasks, "seq": 1,
        "projects": [project("pay", "Payments"), project("led", "Ledger")] }),
    )
}

/// Opens the refunds Task's Overview, as pressing its card's name does.
fn open_refunds(runtime: &mut Runtime<App>) {
    runtime.update(|app, _| {
        let key = app
            .placed()
            .into_iter()
            .find(|p| p.task.id == "t-refunds")
            .expect("the Task is on the board")
            .key;
        app.gesture(collie_desktop_board::board::clicks::Gesture::Name(key));
    });
    assert_eq!(runtime.state.record_tab(), "overview");
}

/// Presses `key`, answers the Guidance page's read and says whose Guidance is shown.
fn guidance_from(
    harness: &Harness<App>,
    runtime: &mut Runtime<App>,
    key: &str,
    at: &mut f64,
) -> String {
    tap(runtime, key, at);
    harness.fake.answer("guidance", Ok(both()));
    settle(harness, runtime);
    runtime.frame_at(*at);
    assert_eq!(runtime.state.nav.page, Page::Guidance);
    runtime.state.title()
}

#[test]
fn a_tasks_overview_opens_its_current_projects_guidance_and_the_manager_keeps_its_own() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(projects_with(json!([refunds_in("pay")])));
    let mut runtime = runtime(app);
    let mut at = 100.0;
    runtime.frame_at(at);

    open_refunds(&mut runtime);
    let shown = guidance_from(&harness, &mut runtime, "overview-guidance", &mut at);
    assert_eq!(shown, "Payments Guidance");
    assert!(said(&runtime, CHOSEN));
    assert!(!said(&runtime, LEDGER), "only the Task's own Project's");

    runtime.update(|app, tx| app.open_scope(Some(payments()), tx));
    runtime.state.nav.chat.set_open(true);
    runtime.state.open_chat();
    runtime.frame_at(at);
    at += 1000.0;
    runtime.frame_at(at);
    let shown = guidance_from(&harness, &mut runtime, "chat-guidance", &mut at);
    assert_eq!(shown, "Payments Guidance", "the Manager's own shortcut");
    assert!(said(&runtime, CHOSEN));

    runtime.state.apply(vm(
        json!({ "_tag": "Upsert", "seq": 2, "task": refunds_in("led") }),
    ));
    runtime.update(|app, tx| app.open_scope(None, tx));
    runtime.frame_at(at);
    open_refunds(&mut runtime);
    let shown = guidance_from(&harness, &mut runtime, "overview-guidance", &mut at);
    assert_eq!(shown, "Ledger Guidance", "its home now");
    assert!(said(&runtime, LEDGER));
    assert!(!said(&runtime, CHOSEN));

    runtime.update(|app, tx| app.open_scope(Some(payments()), tx));
    runtime.frame_at(at);
    at += 1000.0;
    runtime.frame_at(at);
    let shown = guidance_from(&harness, &mut runtime, "chat-guidance", &mut at);
    assert_eq!(
        shown, "Payments Guidance",
        "the Payments Manager still opens Payments"
    );
}

const RATIONALE: &str = "Refunds went out twice last week";
const WAITING: &str = "Hold a refund until its payment has settled";

fn waiting_and_approved() -> Value {
    json!([on(json!({ "guidance": [
        item(json!({ "id": "p-2", "hash": "h-2", "proposed": "Never retry a failed settlement",
            "task": null, "state": "accepted", "text": CHOSEN, "approver": "operator",
            "answered_at": "2026-12-02T10:00:00.000Z" })),
        item(json!({ "proposed": WAITING })),
    ] }))])
}

fn drawn_in(runtime: &Runtime<App>, key: &str, text: &str) -> usize {
    runtime
        .elements()
        .iter()
        .position(|e| {
            e.path.split('/').any(|part| part == key)
                && e.text.as_deref().is_some_and(|t| t.contains(text))
        })
        .unwrap_or_else(|| panic!("{text} is not drawn in {key}"))
}

#[test]
fn one_page_reads_a_waiting_proposal_before_the_approved_guidance_and_accepts_it_as_it_is() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(vm(
        json!({ "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
        "protocol": 5, "herds": [], "tasks": [refunds_in("pay")], "seq": 1 }),
    ));
    app.open_page(Page::Guidance);
    let mut runtime = runtime(app);
    harness.fake.answer("guidance", Ok(waiting_and_approved()));
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    runtime.frame_at(at);

    let proposed = drawn_in(&runtime, "proposal-p-1", WAITING);
    assert!(
        proposed < drawn_in(&runtime, "guidance-p-2", CHOSEN),
        "the waiting proposal comes before the approved guidance"
    );
    assert!(path_of(&runtime, "guidance/guidance-p-2").is_some());
    assert!(said(&runtime, RATIONALE));
    assert!(
        said(&runtime, "Handle duplicate refunds"),
        "its Task, by name"
    );
    assert!(said(&runtime, "Accept as it is"));

    tap(&mut runtime, "proposal-p-1/proposal-accept", &mut at);
    assert_eq!(
        acted(&harness),
        [
            json!({ "installation": "i-vm", "action": { "_tag": "Confirm", "proposal": "p-1", "hash": "h-1" } })
        ]
    );
}

#[test]
fn with_no_proposal_and_no_guidance_the_page_says_what_guidance_is_and_how_it_arrives() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.open_page(Page::Guidance);
    let mut runtime = runtime(app);
    harness.fake.answer("guidance", Ok(json!([on(json!({}))])));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "No guidance yet"));
    assert!(said(
        &runtime,
        "Agents propose it when they learn something worth keeping"
    ));
    support::says_from_its_left(&runtime, "guidance-empty");
}

#[test]
fn the_sidebars_guidance_is_the_whole_flocks_while_a_project_is_open() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(projects_with(json!([])));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| app.open_scope(Some(payments()), tx));
    let mut at = 100.0;
    tap(&mut runtime, "nav-guidance", &mut at);
    harness.fake.answer("guidance", Ok(listed()));
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert_eq!(runtime.state.title(), "Guidance");
    assert!(said(&runtime, LEDGER), "another Project's waiting proposal");
    assert!(said(&runtime, CHOSEN));
}

#[test]
fn written_guidance_is_added_to_the_project_the_page_is_for_in_the_operators_words() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(projects_with(json!([])));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| app.open_guidance(ledger(), tx));
    harness.fake.answer("guidance", Ok(json!([on(json!({}))])));
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "guidance-write", &mut at);
    runtime
        .state
        .pages
        .guidance
        .writing
        .as_mut()
        .expect("the dialog opens")
        .text
        .replace_text(format!(" {LEDGER} "));
    tap(&mut runtime, "guidance-write-submit", &mut at);
    assert_eq!(
        acted(&harness),
        [
            json!({ "installation": "i-vm", "action": { "_tag": "Guidance", "project": "led", "text": LEDGER } })
        ]
    );
    tap(&mut runtime, "guidance-write-text", &mut at);
    runtime.paste("Change after submission");
    runtime.frame_at(at);
    let writing = runtime.state.pages.guidance.writing.as_ref().unwrap();
    assert_eq!(writing.text.text, format!(" {LEDGER} "));
    harness.fake.answer("act", Ok(json!("Guidance added")));
    settle(&harness, &mut runtime);
    assert!(runtime.state.pages.guidance.writing.is_none());
    assert_eq!(harness.fake.asked_of("guidance").len(), 2, "it reads again");
}

#[test]
fn rewording_guidance_keeps_the_original_one_click_away() {
    let harness = Harness::<App>::new();
    let mut runtime = page(&harness, Page::Guidance);
    let mut at = 100.0;
    tap(&mut runtime, "proposal-p-1/proposal-edit", &mut at);
    let editing = runtime.state.pages.guidance.editing.as_mut().unwrap();
    editing.text.replace_text(CHOSEN);
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(runtime.elements().iter().all(|element| {
        !element.path.contains("/guidance-edit-dialog/")
            || element.text.as_deref() != Some("Refunds over 500 EUR need a second approver")
    }));

    tap_label(&mut runtime, "What chat proposed", &mut at);
    drawn_in(
        &runtime,
        "guidance-edit-dialog",
        "Refunds over 500 EUR need a second approver",
    );
    let editing = runtime.state.pages.guidance.editing.as_ref().unwrap();
    assert_eq!(editing.text.text, CHOSEN);
}

fn two_builds(app: &mut App) {
    for (profile, installation, target) in [("p-b1", "i-b1", "mk@b1"), ("p-b2", "i-b2", "mk@b2")] {
        let routed = json!({ "_tag": "Routed",
            "machine": { "profile": profile, "name": "build", "target": target } });
        let snapshot = json!({
                "machine": { "installation": installation, "profile": profile, "name": "build", "target": target },
            "message": { "_tag": "Snapshot", "installation": installation, "build": "0.35.0",
                "protocol": 5, "herds": [], "tasks": [], "seq": 1,
                "projects": [{ "installation": installation, "id": "pay", "name": "Payments",
                    "starred": false, "archived": false, "tasks": 0.0, "needs": 0.0 }] } });
        for one in [routed, snapshot] {
            app.apply(serde_json::from_value(one).unwrap());
        }
    }
}

#[test]
fn same_named_projects_on_same_named_machines_each_receive_their_own_guidance() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    two_builds(&mut app);
    app.open_page(Page::Guidance);
    let mut runtime = runtime(app);
    harness.fake.answer("guidance", Ok(json!([on(json!({}))])));
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    for (label, installation) in [
        ("Payments on build (mk@b1)", "i-b1"),
        ("Payments on build (mk@b2)", "i-b2"),
    ] {
        tap(&mut runtime, "guidance-write", &mut at);
        tap_label(&mut runtime, "Change…", &mut at);
        tap(&mut runtime, "guidance-write-project", &mut at);
        tap_label(&mut runtime, label, &mut at);
        runtime
            .state
            .pages
            .guidance
            .writing
            .as_mut()
            .unwrap()
            .text
            .replace_text(LEDGER.to_string());
        tap(&mut runtime, "guidance-write-submit", &mut at);
        assert_eq!(
            acted(&harness).last().unwrap(),
            &json!({ "installation": installation, "action": {
                "_tag": "Guidance", "project": "pay", "text": LEDGER
            } })
        );
        harness.fake.answer("act", Ok(json!("Guidance added")));
        settle(&harness, &mut runtime);
        harness.fake.answer("guidance", Ok(json!([on(json!({}))])));
        settle(&harness, &mut runtime);
    }
}

#[test]
fn a_task_link_opens_the_board_of_the_tasks_own_project() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(projects_with(json!([refunds_in("led")])));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| app.open_scope(Some(payments()), tx));
    let mut at = 100.0;
    tap(&mut runtime, "nav-guidance", &mut at);
    harness.fake.answer("guidance", Ok(listed()));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "proposal-p-4/proposal-task", &mut at);
    assert_eq!(runtime.state.nav.page, Page::Board);
    assert_eq!(
        runtime.state.nav.scope,
        Some(ledger()),
        "where the Task is shown"
    );
    assert_eq!(
        runtime.state.selected_key().as_deref(),
        Some("i-vm:t-refunds")
    );
}

#[test]
fn write_guidance_says_which_project_it_is_for_and_why_and_changes_it_on_asking() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(projects_with(json!([])));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| app.open_guidance(ledger(), tx));
    harness.fake.answer("guidance", Ok(json!([on(json!({}))])));
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "guidance-write", &mut at);
    assert!(said(&runtime, "For Ledger."));
    assert!(said(&runtime, "The Project you are in."));
    assert!(
        path_of(&runtime, "guidance-write-project").is_none(),
        "the picker waits behind Change…"
    );
    tap_label(&mut runtime, "Change…", &mut at);
    assert!(path_of(&runtime, "guidance-write-project").is_some());

    tap(&mut runtime, "guidance-write-dialog/close", &mut at);
    runtime.update(|app, tx| app.open_scope(None, tx));
    runtime.state.open_page(Page::Guidance);
    harness.fake.answer("guidance", Ok(json!([on(json!({}))])));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "guidance-write", &mut at);
    assert!(said(&runtime, "For Payments."));
    assert!(said(&runtime, "Your first Project."));
}

#[test]
fn an_answer_settles_only_the_form_that_sent_it() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(projects_with(json!([])));
    app.open_page(Page::Guidance);
    let mut runtime = runtime(app);
    harness.fake.answer("guidance", Ok(listed()));
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    let draft = |runtime: &mut Runtime<App>| {
        runtime
            .state
            .pages
            .guidance
            .writing
            .as_mut()
            .expect("the draft is kept")
            .text
            .text
            .clone()
    };

    tap(&mut runtime, "proposal-p-1/proposal-accept", &mut at);
    tap(&mut runtime, "guidance-write", &mut at);
    runtime
        .state
        .pages
        .guidance
        .writing
        .as_mut()
        .unwrap()
        .text
        .replace_text(LEDGER.to_string());
    harness.fake.answer("act", Ok(json!("Confirmed")));
    settle(&harness, &mut runtime);
    assert_eq!(
        draft(&mut runtime),
        LEDGER,
        "the accept leaves the unsent draft alone"
    );

    harness.fake.answer("guidance", Ok(listed()));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "guidance-write-dialog/close", &mut at);
    tap(&mut runtime, "proposal-p-4/proposal-reject", &mut at);
    tap(&mut runtime, "guidance-write", &mut at);
    runtime
        .state
        .pages
        .guidance
        .writing
        .as_mut()
        .unwrap()
        .text
        .replace_text(LEDGER.to_string());
    tap(&mut runtime, "guidance-write-submit", &mut at);
    harness.fake.answer(
        "act",
        Err(collie_desktop_board::calls::CallError(
            "ProposalRefused: not_pending".into(),
        )),
    );
    settle(&harness, &mut runtime);
    let writing = runtime.state.pages.guidance.writing.as_ref().unwrap();
    assert!(
        writing.refused.is_none(),
        "the reject's refusal is not the draft's"
    );
    runtime.frame_at(at);
    assert!(said(&runtime, "Adding…"));
    assert!(said(&runtime, "ProposalRefused: not_pending"));
    harness.fake.answer("act", Ok(json!("Guidance added")));
    settle(&harness, &mut runtime);
    assert!(
        runtime.state.pages.guidance.writing.is_none(),
        "its own answer closes it"
    );
}

#[test]
fn a_reply_to_an_edited_proposal_keeps_a_reopened_draft_of_that_proposal() {
    let harness = Harness::<App>::new();
    let mut runtime = page(&harness, Page::Guidance);
    let mut at = 100.0;
    tap(&mut runtime, "proposal-p-1/proposal-edit", &mut at);
    tap(&mut runtime, "guidance-edit-submit", &mut at);
    tap(&mut runtime, "guidance-edit-dialog/close", &mut at);
    tap(&mut runtime, "proposal-p-1/proposal-edit", &mut at);
    runtime
        .state
        .pages
        .guidance
        .editing
        .as_mut()
        .unwrap()
        .text
        .replace_text(CHOSEN);

    harness.fake.answer("act", Ok(json!("Confirmed")));
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert_eq!(
        runtime
            .state
            .pages
            .guidance
            .editing
            .as_ref()
            .unwrap()
            .text
            .text,
        CHOSEN
    );
    assert!(path_of(&runtime, "guidance-edit-dialog").is_some());
}

/// mk-pc and vm, vm owning Payments and Ledger.
fn with_projects(harness: &Harness<App>) -> App {
    let mut app = flock_app(harness);
    let vm = app
        .machines
        .iter_mut()
        .find(|shown| shown.machine.installation == "i-vm")
        .expect("vm");
    for (id, name, waiting) in [("pay", "Payments", 1.0), ("led", "Ledger", 1.0)] {
        vm.projects.push(
            serde_json::from_value(json!({ "installation": "i-vm", "id": id, "name": name,
                "starred": false, "archived": false, "tasks": 0.0, "needs": 0.0,
                "guidanceWaiting": waiting }))
            .unwrap(),
        );
    }
    app
}

#[test]
fn a_projects_guidance_tab_lists_its_own_proposals_first_and_counts_those_waiting() {
    let harness = Harness::<App>::new();
    let mut runtime = runtime(with_projects(&harness));
    let mut at = 100.0;
    tap(&mut runtime, "project-i-vm-pay", &mut at);
    settle(&harness, &mut runtime);
    assert!(
        harness.fake.asked_of("guidance").is_empty(),
        "the count comes with the Project, so opening it reads no guidance"
    );
    runtime.frame_at(at);
    let tab = runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("project-tab-guidance"))
        .expect("the Guidance tab");
    assert_eq!(tab.label.as_deref(), Some("Guidance, 1 proposal waiting"));
    tap(&mut runtime, "project-tab-guidance", &mut at);
    harness.fake.answer("guidance", Ok(listed()));
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert_eq!(runtime.state.nav.page, Page::Guidance);
    let y = |key: &str| {
        let path = path_of(&runtime, key).unwrap_or_else(|| panic!("no {key}"));
        runtime.find(&path).unwrap().1
    };
    assert!(
        y("proposal-p-1") < y("guidance/guidance-p-2"),
        "the waiting proposal comes before the approved guidance"
    );
    assert!(
        path_of(&runtime, "proposal-p-4").is_none(),
        "Ledger's proposal is not Payments'"
    );
}
