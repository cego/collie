//! Shared-branch approval wait, Manager merge receipt, Revert the merge confirmation,
//! reverted Tasks, and compatibility with older frames.

use crate::support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::board::model::Scope;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::clock::epoch_ms;
use collie_desktop_board::pages::manager::Tab as ManagerTab;
use collie_desktop_board::shell::Page;
use collie_desktop_board::view;
use collie_desktop_protocol::generated::{FlockItem, Message};
use rune::{Env, Runtime};
use serde_json::{Value, json};
use support::{path_of, said, settle, tap};

const NOW_ISO: &str = "2026-12-09T12:00:00.000Z";

fn task_frame(id: &str, name: &str, state: &str, more: Value) -> Value {
    let now = epoch_ms(NOW_ISO).unwrap();
    let mut task = json!({
        "id": id,
        "name": name,
        "project": "monorepo",
        "projectId": { "installation": "i-vm", "id": "mono" },
        "state": state,
        "phase": "review",
        "needs": false,
        "steps": [],
        "sentence": format!("{name} is waiting."),
        "age": "12m",
        "drift": null,
        "held": null,
        "heldBy": null,
        "decision": null,
        "agents": [],
        "children": [],
        "mr": null,
        "branch": "mk/checkout-v2-order-summary",
        "disposition": null,
        "landed": false,
        "ended": null,
        "mrState": null,
        "planReady": false,
        "offer": null,
        "run": format!("r-{id}"),
        "runs": [format!("r-{id}")],
        "at": now - 60_000.0,
    });
    for (key, value) in more.as_object().into_iter().flatten() {
        task[key] = value.clone();
    }
    task
}

fn snapshot(tasks: Vec<Value>) -> FlockItem {
    let item: FlockItem = serde_json::from_value(json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": {
            "_tag": "Snapshot",
            "installation": "i-vm",
            "build": "0.118.0",
            "protocol": 7,
            "herds": [],
            "tasks": tasks,
            "seq": 1,
            "projects": [{
                "installation": "i-vm",
                "id": "mono",
                "name": "Monorepo",
                "starred": false,
                "archived": false,
                "tasks": tasks.len() as f64,
                "needs": 0.0,
                "manager": {
                    "terminal": "collie-manager-mono",
                    "harness": "claude",
                    "model": "opus",
                    "effort": "high",
                    "state": "asleep",
                    "overridden": false,
                    "held": 0.0,
                    "paused": false,
                    "log": { "latest": "log-merge-1", "count": 1, "revision": 1 }
                }
            }]
        }
    }))
    .unwrap();
    assert!(
        matches!(&item, FlockItem::MachineMessage(m) if matches!(&m.message, Message::Snapshot(_))),
        "snapshot fixture did not decode as Message::Snapshot"
    );
    item
}

fn board_rt(harness: &Harness<App>, tasks: Vec<Value>) -> (Runtime<App>, f64) {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = epoch_ms(NOW_ISO);
    app.board.utc_offset = Some(0);
    app.apply(snapshot(tasks));
    let mut rt = Runtime::new(
        app,
        view,
        (1600.0, 2400.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    let at = 2000.0;
    rt.frame(0.0);
    rt.frame_at(at);
    (rt, at)
}

fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

fn node_by_key(rt: &Runtime<App>, key: &str) -> Option<Value> {
    let tree = rt.accessibility_json();
    within(&tree)
        .into_iter()
        .find(|n| n["key"].as_str() == Some(key))
        .cloned()
}

fn said_in(rt: &Runtime<App>, key: &str) -> String {
    let found = node_by_key(rt, key).unwrap_or_else(|| panic!("no {key}"));
    within(&found)
        .into_iter()
        .filter_map(|n| n["name"].as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

#[test]
fn approval_mine_true_shows_needs_your_approval_and_open_mr_to_approve_as_primary() {
    let harness = Harness::<App>::new();
    let mr = "https://gitlab.example/cego/monorepo/-/merge_requests/716";
    let t = task_frame(
        "t1",
        "Checkout v2: order summary",
        "active",
        json!({
            "phase": "review",
            "needs": true,
            "mr": mr,
            "mrState": "open",
            "target": { "branch": "feature/checkout-v2", "shared": "Checkout v2" },
            "approval": {
                "mr": mr,
                "forge": "gitlab",
                "branch": "feature/checkout-v2",
                "mine": true,
                "rules": [{
                    "name": "Checkout owners",
                    "kind": "code_owner",
                    "required": 1,
                    "given": 0,
                    "who": [
                        { "kind": "user", "name": "mk" },
                        { "kind": "user", "name": "carol" }
                    ]
                }]
            }
        }),
    );
    let (mut rt, mut at) = board_rt(&harness, vec![t]);

    assert!(said(&rt, "Needs your approval"));
    let primary = node_by_key(&rt, "card-t1-primary").expect("card primary action");
    assert_eq!(primary["name"].as_str(), Some("Open !716 to approve"));

    tap(&mut rt, "card-t1-primary", &mut at);
    assert_eq!(
        harness.fake.asked_of("openLink"),
        vec![json!({ "url": mr })]
    );

    tap(&mut rt, "card-t1-name", &mut at);
    assert_eq!(rt.state.record_tab(), "overview");
    let wait_text = said_in(&rt, "overview-approval");
    assert!(
        wait_text.contains("Needs your approval"),
        "got: {wait_text}"
    );
    assert!(wait_text.contains("!716"), "got: {wait_text}");
    assert!(wait_text.contains("mk, carol"), "got: {wait_text}");
    assert!(
        wait_text.contains("as GitLab requires for feature/checkout-v2"),
        "got: {wait_text}"
    );
    assert!(
        wait_text.contains("Collie adds none of its own."),
        "got: {wait_text}"
    );
    let open = node_by_key(&rt, "overview-approval-open").expect("overview approval open button");
    assert_eq!(open["name"].as_str(), Some("Open !716 to approve"));
    tap(&mut rt, "overview-approval-open", &mut at);
    assert_eq!(
        harness.fake.asked_of("openLink"),
        vec![json!({ "url": mr }), json!({ "url": mr })]
    );
}

#[test]
fn approval_mine_false_shows_waits_for_approval_with_names_and_secondary_open() {
    let harness = Harness::<App>::new();
    let mr = "https://gitlab.example/cego/monorepo/-/merge_requests/716";
    let t = task_frame(
        "t2",
        "Checkout v2: order summary",
        "active",
        json!({
            "phase": "review",
            "needs": false,
            "mr": mr,
            "mrState": "open",
            "target": { "branch": "feature/checkout-v2", "shared": "Checkout v2" },
            "approval": {
                "mr": mr,
                "forge": "gitlab",
                "branch": "feature/checkout-v2",
                "mine": false,
                "rules": [{
                    "name": "/apps/checkout/",
                    "kind": "code_owner",
                    "required": 1,
                    "given": 0,
                    "who": [
                        { "kind": "user", "name": "carol" },
                        { "kind": "group", "name": "shop/checkout" }
                    ]
                }]
            }
        }),
    );
    let (mut rt, mut at) = board_rt(&harness, vec![t]);

    assert!(said(&rt, "Waits for 1 approval"));
    assert!(!said(&rt, "Needs your approval"));
    if let Some(primary) = node_by_key(&rt, "card-t2-primary") {
        assert_ne!(primary["name"].as_str(), Some("Open !716 to approve"));
    }

    tap(&mut rt, "card-t2-name", &mut at);
    assert_eq!(rt.state.record_tab(), "overview");
    let wait_text = said_in(&rt, "overview-approval");
    assert!(
        wait_text.contains(
            "Waits for 1 approval on !716 from carol, shop/checkout, as GitLab requires for feature/checkout-v2. Collie adds none of its own."
        ),
        "got: {wait_text}"
    );
    let open = node_by_key(&rt, "overview-approval-open").expect("overview approval open button");
    assert_eq!(open["name"].as_str(), Some("Open !716"));
}

#[test]
fn approval_mine_null_or_who_null_shows_forge_does_not_say_line() {
    let harness = Harness::<App>::new();
    let gl_mr = "https://gitlab.example/cego/monorepo/-/merge_requests/716";
    let t_gl = task_frame(
        "t3",
        "GitLab Free wait",
        "active",
        json!({
            "phase": "review",
            "needs": false,
            "mr": gl_mr,
            "mrState": "open",
            "approval": {
                "mr": gl_mr,
                "forge": "gitlab",
                "branch": "feature/checkout-v2",
                "mine": null,
                "rules": [{
                    "name": "All Members",
                    "kind": "branch",
                    "required": 1,
                    "given": 0,
                    "who": null
                }]
            }
        }),
    );
    let (mut rt, mut at) = board_rt(&harness, vec![t_gl]);
    assert!(said(&rt, "Waits for 1 approval"));
    assert!(!said(&rt, "Needs your approval"));
    tap(&mut rt, "card-t3-name", &mut at);
    let wait_text = said_in(&rt, "overview-approval");
    assert!(
        wait_text.contains("GitLab does not say who may approve this merge request"),
        "got: {wait_text}"
    );
    assert!(
        wait_text.contains("as GitLab requires for feature/checkout-v2"),
        "got: {wait_text}"
    );
    assert!(
        wait_text.contains("Collie adds none of its own."),
        "got: {wait_text}"
    );
    assert_eq!(
        node_by_key(&rt, "overview-approval-open")
            .and_then(|n| n["name"].as_str().map(String::from)),
        Some("Open !716".into())
    );

    let harness_gh = Harness::<App>::new();
    let gh_mr = "https://github.com/cego/collie/pull/42";
    let t_gh = task_frame(
        "t4",
        "GitHub team wait",
        "active",
        json!({
            "phase": "review",
            "needs": false,
            "mr": gh_mr,
            "mrState": "open",
            "approval": {
                "mr": gh_mr,
                "forge": "github",
                "branch": "feature/v2",
                "mine": null,
                "rules": [{
                    "name": "Code owners",
                    "kind": "code_owner",
                    "required": 2,
                    "given": 0,
                    "who": [{ "kind": "team", "name": "cego/checkout" }]
                }]
            }
        }),
    );
    let (mut rt_gh, mut at_gh) = board_rt(&harness_gh, vec![t_gh]);
    assert!(said(&rt_gh, "Waits for 2 approvals"));
    tap(&mut rt_gh, "card-t4-name", &mut at_gh);
    let gh_text = said_in(&rt_gh, "overview-approval");
    assert!(
        gh_text.contains("GitHub does not say who may approve this merge request"),
        "got: {gh_text}"
    );
    assert!(
        gh_text.contains("as GitHub requires for feature/v2"),
        "got: {gh_text}"
    );
    assert_eq!(
        node_by_key(&rt_gh, "overview-approval-open")
            .and_then(|n| n["name"].as_str().map(String::from)),
        Some("Open #42".into())
    );
    assert!(path_of(&rt_gh, "overview-approval").is_some());
}

fn manager_merge_task(id: &str, extra_target: Value) -> Value {
    let mr = "https://gitlab.example/cego/monorepo/-/merge_requests/713";
    let mut target = json!({
        "branch": "feature/checkout-v2",
        "shared": "Checkout v2",
        "merge": {
            "by": "manager",
            "entry": "log-merge-1",
            "at": "2026-12-09T11:30:00.000Z",
            "sha": "abc1234567890"
        }
    });
    for (k, v) in extra_target.as_object().into_iter().flatten() {
        target[k] = v.clone();
    }
    task_frame(
        id,
        "Checkout v2: payment step",
        "done",
        json!({
            "phase": "done",
            "landed": true,
            "ended": epoch_ms("2026-12-09T11:30:00.000Z").unwrap(),
            "mr": mr,
            "mrState": "merged",
            "target": target
        }),
    )
}

fn manager_report_with_merge_entry() -> Value {
    json!({
        "wakes": [],
        "rotations": [],
        "agent": [
            { "harness": "claude", "model": "opus", "effort": "high", "running": true }
        ],
        "usage": { "turns": 2, "tokens": 12000.0, "context": 8000.0, "perTurn": 1.0 },
        "held": [],
        "policy": { "routine": "warm", "checkIn": "off" },
        "log": {
            "entries": [{
                "id": "log-merge-1",
                "at": "2026-12-09T11:30:00.000Z",
                "kind": "acted",
                "grant": "merge_shared",
                "title": "Merged !713 into feature/checkout-v2",
                "why": "The forge allowed the merge into feature/checkout-v2: approved by carol; pipeline passed",
                "evidence": [
                    "https://gitlab.example/cego/monorepo/-/merge_requests/713",
                    "approved by carol",
                    "pipeline passed"
                ],
                "receipt": {
                    "request": "req-merge-1",
                    "state": "applied",
                    "note": "Merged !713 into feature/checkout-v2",
                    "sha": "abc1234567890"
                },
                "undo": {
                    "label": "Revert the merge",
                    "action": { "kind": "start" }
                }
            }],
            "count": 1
        }
    })
}

#[test]
fn manager_merge_receipt_shows_facts_and_opens_shared_branch_and_log() {
    let harness = Harness::<App>::new();
    let (mut rt, mut at) = board_rt(&harness, vec![manager_merge_task("m1", json!({}))]);

    tap(&mut rt, "done-m1", &mut at);
    assert_eq!(rt.state.record_tab(), "overview");
    harness
        .fake
        .answer("manager", Ok(manager_report_with_merge_entry()));
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    let receipt = said_in(&rt, "overview-merge-receipt");
    assert!(
        receipt.contains("The Project Manager merged !713 into feature/checkout-v2"),
        "got: {receipt}"
    );
    assert!(receipt.contains("30 minutes ago"), "got: {receipt}");
    assert!(receipt.contains("approved by carol"), "got: {receipt}");
    assert!(receipt.contains("pipeline passed"), "got: {receipt}");
    assert!(
        receipt.contains(
            "Nothing reached the default branch: that happens with the branch's final merge request, which is yours"
        ),
        "got: {receipt}"
    );
    assert!(path_of(&rt, "overview-revert-merge").is_some());
    assert!(path_of(&rt, "overview-shared-branch").is_some());
    assert!(path_of(&rt, "overview-manager-log").is_some());

    tap(&mut rt, "overview-shared-branch", &mut at);
    assert_eq!(rt.state.nav.page, Page::SharedBranches);

    let harness2 = Harness::<App>::new();
    let (mut rt2, mut at2) = board_rt(&harness2, vec![manager_merge_task("m2", json!({}))]);
    tap(&mut rt2, "done-m2", &mut at2);
    harness2
        .fake
        .answer("manager", Ok(manager_report_with_merge_entry()));
    settle(&harness2, &mut rt2);
    at2 += 600.0;
    rt2.frame_at(at2);
    tap(&mut rt2, "overview-manager-log", &mut at2);
    assert_eq!(rt2.state.nav.page, Page::Manager);
    assert_eq!(rt2.state.pages.manager.tab, ManagerTab::Log);
}

#[test]
fn revert_the_merge_asks_once_cancel_sends_nothing_and_confirm_sends_manager_undo() {
    let harness = Harness::<App>::new();
    let (mut rt, mut at) = board_rt(&harness, vec![manager_merge_task("m3", json!({}))]);

    tap(&mut rt, "done-m3", &mut at);
    harness
        .fake
        .answer("manager", Ok(manager_report_with_merge_entry()));
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    tap(&mut rt, "overview-revert-merge", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    assert!(
        said(
            &rt,
            "Collie opens a merge request on feature/checkout-v2 that reverts !713. It never rewrites the branch or force-pushes."
        ),
        "confirmation copy missing"
    );
    assert!(harness.fake.asked_of("act").is_empty());

    tap(&mut rt, "revert-merge-cancel", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    assert!(rt.state.board.dialog.is_none());
    assert!(harness.fake.asked_of("act").is_empty());
    assert!(path_of(&rt, "revert-merge-confirm").is_none());

    tap(&mut rt, "overview-revert-merge", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    tap(&mut rt, "revert-merge-confirm", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    assert!(rt.state.board.dialog.is_none());
    let actions: Vec<Value> = harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|one| {
            assert_eq!(one["installation"], "i-vm");
            one["action"].clone()
        })
        .collect();
    assert_eq!(
        actions,
        vec![json!({
            "_tag": "ManagerUndo",
            "project": "mono",
            "entry": "log-merge-1"
        })]
    );
}

#[test]
fn reverted_task_reads_reverted_on_branch_and_offers_no_revert_again() {
    let harness = Harness::<App>::new();
    let revert_mr = "https://gitlab.example/cego/monorepo/-/merge_requests/720";
    let (mut rt, mut at) = board_rt(
        &harness,
        vec![manager_merge_task(
            "m4",
            json!({ "reverted": { "mr": revert_mr } }),
        )],
    );

    assert!(said(&rt, "Reverted on feature/checkout-v2"));
    tap(&mut rt, "done-m4", &mut at);
    assert_eq!(rt.state.record_tab(), "overview");
    assert!(said(&rt, "Reverted on feature/checkout-v2"));
    assert!(path_of(&rt, "overview-revert-merge").is_none());
}

#[test]
fn frames_without_new_fields_draw_unchanged() {
    let harness = Harness::<App>::new();
    let active = task_frame(
        "old-active",
        "Legacy active task",
        "active",
        json!({
            "phase": "building",
            "mr": "https://gitlab.example/cego/monorepo/-/merge_requests/501",
            "mrState": "open"
        }),
    );
    let merged = task_frame(
        "old-done",
        "Legacy shared merge",
        "done",
        json!({
            "phase": "done",
            "landed": true,
            "ended": epoch_ms("2026-12-09T11:00:00.000Z").unwrap(),
            "mr": "https://gitlab.example/cego/monorepo/-/merge_requests/502",
            "mrState": "merged",
            "target": { "branch": "feature/legacy", "shared": "Legacy" }
        }),
    );
    let item: FlockItem = serde_json::from_value(json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": {
            "_tag": "Snapshot",
            "installation": "i-vm",
            "build": "0.118.0",
            "protocol": 7,
            "herds": [],
            "tasks": [active, merged],
            "seq": 1,
            "projects": [{
                "installation": "i-vm",
                "id": "mono",
                "name": "Monorepo",
                "starred": false,
                "archived": false,
                "tasks": 2.0,
                "needs": 0.0,
                "manager": {
                    "terminal": "collie-manager-mono",
                    "harness": "claude",
                    "model": "opus",
                    "effort": "high",
                    "state": "asleep",
                    "overridden": false,
                    "held": 0.0,
                    "paused": false,
                    "grants": {
                        "start": "own",
                        "follow_up": "own",
                        "heal": "own",
                        "answer": "own",
                        "past_usage": "own",
                        "locked": ["merge_default", "release", "stage"]
                    }
                }
            }]
        }
    }))
    .unwrap();
    assert!(matches!(
        &item,
        FlockItem::MachineMessage(m) if matches!(&m.message, Message::Snapshot(_))
    ));

    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = epoch_ms(NOW_ISO);
    app.board.utc_offset = Some(0);
    app.apply(item);
    let mut rt = Runtime::new(
        app,
        view,
        (1600.0, 2400.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    let mut at = 2000.0;
    rt.frame(0.0);
    rt.frame_at(at);

    assert!(said(&rt, "Working"));
    assert!(!said(&rt, "Needs your approval"));
    assert!(!said(&rt, "Waits for"));
    assert!(!said(&rt, "Reverted on"));
    assert_eq!(
        node_by_key(&rt, "card-old-active-primary")
            .and_then(|n| n["name"].as_str().map(String::from)),
        Some("Go to pane".into())
    );

    tap(&mut rt, "card-old-active-name", &mut at);
    assert!(path_of(&rt, "overview-approval").is_none());
    assert!(path_of(&rt, "overview-merge-receipt").is_none());
    rt.update(|app, _| app.back());
    at += 600.0;
    rt.frame_at(at);

    tap(&mut rt, "done-old-done", &mut at);
    assert!(said(&rt, "Merged into feature/legacy"));
    assert!(path_of(&rt, "overview-approval").is_none());
    assert!(path_of(&rt, "overview-merge-receipt").is_none());
    assert!(path_of(&rt, "overview-revert-merge").is_none());
    assert!(!said(&rt, "Reverted on"));

    rt.update(|app, tx| {
        app.open_scope(
            Some(Scope {
                installation: "i-vm".into(),
                id: "mono".into(),
            }),
            tx,
        );
        app.open_page(Page::Manager);
    });
    at += 600.0;
    rt.frame_at(at);
    tap(&mut rt, "manager-tab-grants", &mut at);
    assert!(said(&rt, "Start work"));
    assert!(said(&rt, "Keep going past usage limits"));
    assert!(path_of(&rt, "manager-grant-merge_shared").is_none());
    assert!(!said(&rt, "Merge into a shared branch"));
}

#[test]
fn github_approval_with_code_owner_and_branch_count_does_not_overcount() {
    let harness = Harness::<App>::new();
    let mr = "https://github.com/cego/collie/pull/42";
    let t = task_frame(
        "gh-both",
        "GitHub code owners and branch count",
        "active",
        json!({
            "phase": "review",
            "needs": false,
            "mr": mr,
            "mrState": "open",
            "target": { "branch": "feature/v2", "shared": "v2" },
            "approval": {
                "mr": mr,
                "forge": "github",
                "branch": "feature/v2",
                "mine": false,
                "rules": [
                    {
                        "name": "the code owners",
                        "kind": "code_owner",
                        "required": 1,
                        "given": 0,
                        "who": [{ "kind": "user", "name": "carol" }]
                    },
                    {
                        "name": "feature/v2's branch protection",
                        "kind": "branch",
                        "required": 2,
                        "given": 0,
                        "who": null
                    }
                ]
            }
        }),
    );
    let (mut rt, mut at) = board_rt(&harness, vec![t]);

    assert!(said(&rt, "Waits for 2 approvals"));
    assert!(!said(&rt, "Waits for 3 approvals"));

    tap(&mut rt, "card-gh-both-name", &mut at);
    let wait_text = said_in(&rt, "overview-approval");
    assert!(
        wait_text.contains("Waits for 2 approvals on #42 from carol"),
        "got: {wait_text}"
    );
    assert!(!wait_text.contains("3 approvals"), "got: {wait_text}");
}

#[test]
fn revert_confirm_on_overview_refreshes_merge_entry_to_undone() {
    let harness = Harness::<App>::new();
    let (mut rt, mut at) = board_rt(&harness, vec![manager_merge_task("m-undo", json!({}))]);

    tap(&mut rt, "done-m-undo", &mut at);
    assert!(
        harness
            .fake
            .answer("manager", Ok(manager_report_with_merge_entry()))
    );
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);
    assert!(path_of(&rt, "overview-revert-merge").is_some());

    tap(&mut rt, "overview-revert-merge", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    tap(&mut rt, "revert-merge-confirm", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    assert!(
        harness
            .fake
            .answer("act", Ok(json!("Started revert-merge")))
    );
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    assert_eq!(
        harness.fake.asked_of("manager").len(),
        2,
        "expected fresh manager read after ManagerUndo succeeds"
    );
    let mut refreshed = manager_report_with_merge_entry();
    refreshed["log"]["entries"][0]["undone"] = json!({
        "at": "2026-12-09T12:00:05.000Z",
        "by": "human",
        "receipt": {
            "request": "req-undo-1",
            "state": "applied",
            "note": "Started revert-merge"
        }
    });
    assert!(harness.fake.answer("manager", Ok(refreshed)));
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    let receipt = said_in(&rt, "overview-merge-receipt");
    assert!(receipt.contains("Undone by you"), "got: {receipt}");
    assert!(path_of(&rt, "overview-revert-merge").is_none());
}

#[test]
fn merge_receipt_pages_past_first_manager_log_page_to_find_older_entry() {
    let harness = Harness::<App>::new();
    let (mut rt, mut at) = board_rt(&harness, vec![manager_merge_task("m-paged", json!({}))]);

    tap(&mut rt, "done-m-paged", &mut at);
    let page1 = json!({
        "wakes": [],
        "rotations": [],
        "agent": [
            { "harness": "claude", "model": "opus", "effort": "high", "running": true }
        ],
        "usage": { "turns": 2, "tokens": 12000.0, "context": 8000.0, "perTurn": 1.0 },
        "held": [],
        "policy": { "routine": "warm", "checkIn": "off" },
        "log": {
            "entries": [{
                "id": "log-recent-25",
                "at": "2026-12-09T11:55:00.000Z",
                "kind": "acted",
                "grant": "start",
                "why": "Started unrelated work",
                "evidence": []
            }],
            "count": 25,
            "next": "log-recent-25"
        }
    });
    assert!(harness.fake.answer("manager", Ok(page1)));
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    let asked = harness.fake.asked_of("manager");
    assert_eq!(asked.len(), 2, "expected second page fetch: {asked:?}");
    assert_eq!(asked[1]["before"], "log-recent-25");

    assert!(
        harness
            .fake
            .answer("manager", Ok(manager_report_with_merge_entry()))
    );
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    let receipt = said_in(&rt, "overview-merge-receipt");
    assert!(receipt.contains("approved by carol"), "got: {receipt}");
    assert!(receipt.contains("pipeline passed"), "got: {receipt}");
}

#[test]
fn merge_receipt_does_not_bleed_another_projects_manager_log_entry() {
    let harness = Harness::<App>::new();
    let item: FlockItem = serde_json::from_value(json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": {
            "_tag": "Snapshot",
            "installation": "i-vm",
            "build": "0.118.0",
            "protocol": 7,
            "herds": [],
            "tasks": [manager_merge_task("m-scoped", json!({}))],
            "seq": 1,
            "projects": [
                {
                    "installation": "i-vm",
                    "id": "other",
                    "name": "Other",
                    "starred": false,
                    "archived": false,
                    "tasks": 0.0,
                    "needs": 0.0,
                    "manager": {
                        "terminal": "collie-manager-other",
                        "harness": "claude",
                        "model": "opus",
                        "effort": "high",
                        "state": "asleep",
                        "overridden": false,
                        "held": 0.0,
                        "paused": false,
                        "log": { "latest": "log-merge-1", "count": 1, "revision": 1 }
                    }
                },
                {
                    "installation": "i-vm",
                    "id": "mono",
                    "name": "Monorepo",
                    "starred": false,
                    "archived": false,
                    "tasks": 1.0,
                    "needs": 0.0,
                    "manager": {
                        "terminal": "collie-manager-mono",
                        "harness": "claude",
                        "model": "opus",
                        "effort": "high",
                        "state": "asleep",
                        "overridden": false,
                        "held": 0.0,
                        "paused": false,
                        "log": { "latest": "log-merge-1", "count": 1, "revision": 1 }
                    }
                }
            ]
        }
    }))
    .unwrap();
    assert!(matches!(
        &item,
        FlockItem::MachineMessage(m) if matches!(&m.message, Message::Snapshot(_))
    ));
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = epoch_ms(NOW_ISO);
    app.board.utc_offset = Some(0);
    app.apply(item);
    let mut rt = Runtime::new(
        app,
        view,
        (1600.0, 2400.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    let mut at = 2000.0;
    rt.frame(0.0);
    rt.frame_at(at);

    // Populate pages.manager.log_entries with project "other"'s log-merge-1 entry
    rt.update(|app, tx| {
        app.open_scope(
            Some(Scope {
                installation: "i-vm".into(),
                id: "other".into(),
            }),
            tx,
        );
        app.open_page(Page::Manager);
    });
    at += 600.0;
    rt.frame_at(at);
    let other_report = json!({
        "wakes": [],
        "rotations": [],
        "agent": [
            { "harness": "claude", "model": "opus", "effort": "high", "running": true }
        ],
        "usage": { "turns": 1, "tokens": 1000.0, "context": 1000.0, "perTurn": 1.0 },
        "held": [],
        "policy": { "routine": "warm", "checkIn": "off" },
        "log": {
            "entries": [{
                "id": "log-merge-1",
                "at": "2026-12-09T11:30:00.000Z",
                "kind": "acted",
                "grant": "merge_shared",
                "title": "Merged !999 into other/branch",
                "why": "WRONG PROJECT REASON",
                "evidence": [
                    "https://gitlab.example/cego/other/-/merge_requests/999",
                    "wrong project chip"
                ],
                "undone": {
                    "at": "2026-12-09T11:40:00.000Z",
                    "by": "human",
                    "receipt": {
                        "request": "req-other-undo",
                        "state": "applied",
                        "note": "Undone in other"
                    }
                }
            }],
            "count": 1
        }
    });
    assert!(harness.fake.answer("manager", Ok(other_report)));
    harness
        .fake
        .answer("projectHandover", Ok(json!("Other handover")));
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    // Return to board (all tasks) and open mono's Task without answering mono's manager RPC yet
    rt.update(|app, tx| {
        app.open_scope(None, tx);
        app.open_page(Page::Board);
    });
    at += 600.0;
    rt.frame_at(at);
    tap(&mut rt, "done-m-scoped", &mut at);

    let receipt = said_in(&rt, "overview-merge-receipt");
    assert!(
        !receipt.contains("WRONG PROJECT REASON"),
        "bled other project's log entry: {receipt}"
    );
    assert!(
        !receipt.contains("wrong project chip"),
        "bled other project's evidence: {receipt}"
    );
    assert!(
        !receipt.contains("Undone by you"),
        "bled other project's undone state: {receipt}"
    );
    assert!(path_of(&rt, "overview-revert-merge").is_some());
}

#[test]
fn merge_receipt_and_revert_dialog_name_merged_mr_when_revert_mr_is_open() {
    let harness = Harness::<App>::new();
    let mut task = manager_merge_task("m-open-rev", json!({}));
    task["state"] = json!("active");
    task["phase"] = json!("review");
    task["landed"] = json!(false);
    task["mr"] = json!("https://gitlab.example/cego/monorepo/-/merge_requests/720");
    task["mrState"] = json!("open");
    let (mut rt, mut at) = board_rt(&harness, vec![task]);

    tap(&mut rt, "card-m-open-rev-name", &mut at);
    assert!(
        harness
            .fake
            .answer("manager", Ok(manager_report_with_merge_entry()))
    );
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    let receipt = said_in(&rt, "overview-merge-receipt");
    assert!(
        receipt.contains("The Project Manager merged !713 into feature/checkout-v2"),
        "got: {receipt}"
    );
    assert!(!receipt.contains("!720"), "got: {receipt}");

    tap(&mut rt, "overview-revert-merge", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    assert!(
        said(
            &rt,
            "Collie opens a merge request on feature/checkout-v2 that reverts !713. It never rewrites the branch or force-pushes."
        ),
        "dialog should name !713, not !720"
    );
}

#[test]
fn reverted_task_with_live_followup_run_shows_live_state_not_reverted() {
    let harness = Harness::<App>::new();
    let revert_mr = "https://gitlab.example/cego/monorepo/-/merge_requests/720";
    let t = task_frame(
        "m-followup",
        "Follow-up after revert",
        "active",
        json!({
            "phase": "building",
            "landed": false,
            "mr": "https://gitlab.example/cego/monorepo/-/merge_requests/725",
            "mrState": "open",
            "target": {
                "branch": "feature/checkout-v2",
                "shared": "Checkout v2",
                "reverted": { "mr": revert_mr }
            }
        }),
    );
    let (rt, _) = board_rt(&harness, vec![t]);

    assert!(said(&rt, "Working"));
    assert!(!said(&rt, "Reverted on feature/checkout-v2"));
}
