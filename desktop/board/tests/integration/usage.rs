//! The Usage page: one section per Subscription account across the live Machines (ADR-0049),
//! and the page asking the fake core.

use crate::support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::clock::Zone;
use collie_desktop_board::pages::usage::{Level, Section, usage_accounts, usage_page};
use collie_desktop_board::shell::Page;
use collie_desktop_protocol::generated::{Subscription, UsageSuccessItem};
use serde_json::{Value, json};
use support::{flock_app, runtime, said, settle, tap_label};

const NOW: f64 = 1_791_446_400_000.0; // 2026-10-08T08:00:00Z

fn merged(mut base: Value, over: Value) -> Value {
    for (key, value) in over.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn window(over: Value) -> Value {
    merged(
        json!({ "kind": "session", "label": "Session", "model": null, "usedPercent": 0,
            "resetsAt": "2026-10-08T10:10:00Z", "reached": false }),
        over,
    )
}

fn reading(over: Value) -> Value {
    merged(
        json!({ "subscription": "claude", "account": "org:acct", "accountLabel": "me@example.com",
            "plan": "max", "windows": [window(json!({ "usedPercent": 31 }))],
            "at": "2026-10-08T07:57:00Z", "source": "claude-usage", "problem": null }),
        over,
    )
}

fn chatgpt(over: Value) -> Value {
    reading(merged(
        json!({ "subscription": "chatgpt", "account": "workspace", "source": "codex-app-server" }),
        over,
    ))
}

fn machine(name: &str, readings: Vec<Value>) -> Value {
    json!({ "profile": format!("p-{name}"), "name": name, "readings": readings, "problem": null })
}

fn machines(list: Vec<Value>) -> Vec<UsageSuccessItem> {
    serde_json::from_value(Value::Array(list)).unwrap()
}

fn live(names: &[&str]) -> Vec<String> {
    names.iter().map(|n| format!("p-{n}")).collect()
}

const EXPIRED: &str = "Claude Code's login expired; it refreshes when Claude Code next runs";

#[test]
fn a_machine_that_is_not_live_adds_nothing_and_takes_nothing_from_anothers_reading() {
    let accounts = usage_accounts(
        &machines(vec![
            machine("mk-pc", vec![reading(json!({}))]),
            machine(
                "gone",
                vec![
                    reading(json!({ "windows": [window(json!({ "usedPercent": 90 }))],
                        "at": "2026-10-08T07:59:00Z" })),
                    chatgpt(json!({})),
                ],
            ),
        ]),
        &live(&["mk-pc"]),
    );
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].newest.as_ref().unwrap().1, "mk-pc");
    let on: Vec<&str> = accounts[0].machines.iter().map(|m| m.0.as_str()).collect();
    assert_eq!(on, ["mk-pc"]);
}

#[test]
fn every_live_machine_on_the_account_is_listed_with_its_own_reading_in_the_flocks_order() {
    let expired = reading(json!({ "windows": [], "problem": "Claude Code's login expired" }));
    let accounts = usage_accounts(
        &machines(vec![
            machine("mk-pc", vec![reading(json!({}))]),
            machine("vm-mk", vec![expired]),
        ]),
        &live(&["vm-mk", "mk-pc"]),
    );
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].newest.as_ref().unwrap().1, "mk-pc");
    let on: Vec<(&str, Option<&str>)> = accounts[0]
        .machines
        .iter()
        .map(|(name, reading)| (name.as_str(), reading.problem.as_deref()))
        .collect();
    assert_eq!(
        on,
        [
            ("vm-mk", Some("Claude Code's login expired")),
            ("mk-pc", None)
        ]
    );
}

#[test]
fn an_account_read_only_with_problems_is_a_group_with_no_newest_reading() {
    let accounts = usage_accounts(
        &machines(vec![machine(
            "mk-pc",
            vec![reading(
                json!({ "windows": [], "problem": "Claude Code's login expired" }),
            )],
        )]),
        &live(&["mk-pc"]),
    );
    assert_eq!(accounts.len(), 1);
    assert!(accounts[0].newest.is_none());
    assert_eq!(accounts[0].machines.len(), 1);
}

#[test]
fn accounts_are_ordered_by_subscription_then_label_with_none_last() {
    let accounts = usage_accounts(
        &machines(vec![machine(
            "mk-pc",
            vec![
                chatgpt(json!({ "accountLabel": "me@example.com" })),
                reading(json!({ "account": null, "accountLabel": null })),
                reading(json!({ "account": "org:z", "accountLabel": "z@example.com" })),
                reading(json!({ "account": "org:a", "accountLabel": "a@example.com" })),
            ],
        )]),
        &live(&["mk-pc"]),
    );
    let order: Vec<(Subscription, Option<&str>)> = accounts
        .iter()
        .map(|a| (a.subscription.clone(), a.label.as_deref()))
        .collect();
    assert_eq!(
        order,
        [
            (Subscription::Claude, Some("a@example.com")),
            (Subscription::Claude, Some("z@example.com")),
            (Subscription::Claude, None),
            (Subscription::Chatgpt, Some("me@example.com")),
        ]
    );
}

fn page(list: Vec<Value>, on: &[&str]) -> collie_desktop_board::pages::usage::PageView {
    usage_page(&machines(list), &live(on), NOW, &Zone::utc())
}

const LAPTOP: [&str; 2] = ["mk-laptop", "vm-mk"];

#[test]
fn one_claude_seat_and_one_chatgpt_account_on_two_machines_are_two_sections_each_listing_both() {
    let team = reading(json!({ "account": "org-cego:acct", "accountLabel": "mk@cego.dk" }));
    let seat = chatgpt(json!({ "accountLabel": "mk@cego.dk", "plan": "team" }));
    let shown = page(
        vec![
            machine(
                "mk-laptop",
                vec![
                    team.clone(),
                    merged(
                        seat.clone(),
                        json!({ "windows": [window(json!({ "usedPercent": 2 }))],
                            "at": "2026-10-08T07:59:00Z" }),
                    ),
                ],
            ),
            machine(
                "vm-mk",
                vec![
                    merged(
                        team,
                        json!({ "windows": [window(json!({ "usedPercent": 72 }))],
                            "at": "2026-10-08T07:59:00Z" }),
                    ),
                    seat,
                ],
            ),
        ],
        &LAPTOP,
    );
    assert!(shown.not_read.is_empty());
    type Shown<'a> = (
        &'a str,
        Vec<u32>,
        Option<&'a str>,
        Vec<(&'a str, Option<&'a str>)>,
    );
    let sections: Vec<Shown> = shown
        .sections
        .iter()
        .map(|s| {
            (
                s.title.as_str(),
                s.windows.iter().map(|w| w.percent).collect(),
                s.said.as_deref(),
                s.machines
                    .iter()
                    .map(|(n, p)| (n.as_str(), p.as_deref()))
                    .collect(),
            )
        })
        .collect();
    let both = vec![("mk-laptop", None), ("vm-mk", None)];
    assert_eq!(
        sections,
        [
            (
                "Claude · max · mk@cego.dk",
                vec![72],
                Some("as of 1 minute ago · read on vm-mk · Claude's usage endpoint"),
                both.clone()
            ),
            (
                "ChatGPT · team · mk@cego.dk",
                vec![2],
                Some("as of 1 minute ago · read on mk-laptop · Codex's app server"),
                both
            ),
        ]
    );
    assert_eq!(
        shown.sections[0].windows[0].reset.as_deref(),
        Some("resets 10:10 (in 2h 10m)")
    );
}

#[test]
fn an_expired_login_on_one_machine_is_said_beside_it_while_the_others_windows_are_shown() {
    let shown = page(
        vec![
            machine(
                "mk-laptop",
                vec![reading(
                    json!({ "windows": [], "problem": EXPIRED, "at": "2026-10-08T07:59:00Z" }),
                )],
            ),
            machine("vm-mk", vec![reading(json!({}))]),
        ],
        &LAPTOP,
    );
    assert_eq!(shown.sections.len(), 1);
    let section = &shown.sections[0];
    assert_eq!(
        section
            .windows
            .iter()
            .map(|w| w.percent)
            .collect::<Vec<_>>(),
        [31]
    );
    assert!(section.said.as_deref().unwrap().contains("read on vm-mk"));
    assert_eq!(
        section.machines,
        [
            ("mk-laptop".to_string(), Some(EXPIRED.to_string())),
            ("vm-mk".to_string(), None)
        ]
    );
}

#[test]
fn an_account_read_only_with_problems_is_a_section_with_its_title_and_no_windows() {
    let refused = "Claude's usage endpoint refused";
    let shown = page(
        vec![
            machine(
                "mk-laptop",
                vec![reading(json!({ "windows": [], "problem": EXPIRED }))],
            ),
            machine(
                "vm-mk",
                vec![reading(json!({ "windows": [], "problem": refused }))],
            ),
        ],
        &LAPTOP,
    );
    assert_eq!(
        shown.sections,
        [Section {
            key: "claude:org:acct".into(),
            title: "Claude · max · me@example.com".into(),
            windows: vec![],
            said: None,
            machines: vec![
                ("mk-laptop".into(), Some(EXPIRED.into())),
                ("vm-mk".into(), Some(refused.into())),
            ],
        }]
    );
}

#[test]
fn a_reading_with_no_account_and_no_numbers_and_a_machine_whose_host_gave_none_are_not_read() {
    let mut laptop = machine("mk-laptop", vec![]);
    laptop["problem"] = json!("can't say; upgrade this Machine");
    let shown = page(
        vec![
            laptop,
            machine(
                "vm-mk",
                vec![chatgpt(
                    json!({ "account": null, "accountLabel": null, "windows": [],
                    "problem": "Codex is not logged in on this Machine; run `codex login`" }),
                )],
            ),
        ],
        &LAPTOP,
    );
    assert!(shown.sections.is_empty());
    let said: Vec<&str> = shown.not_read.iter().map(|(_, s)| s.as_str()).collect();
    assert_eq!(
        said,
        [
            "mk-laptop: can't say; upgrade this Machine",
            "vm-mk · ChatGPT: Codex is not logged in on this Machine; run `codex login`",
        ]
    );
}

#[test]
fn a_window_past_its_reset_is_unused_and_a_full_one_is_out() {
    let shown = page(
        vec![machine(
            "mk-laptop",
            vec![reading(json!({ "windows": [
                window(json!({ "usedPercent": 100, "reached": true, "resetsAt": "2026-10-08T07:00:00Z" })),
                window(json!({ "kind": "weekly", "label": "Weekly", "usedPercent": 100, "resetsAt": null })),
                window(json!({ "kind": "weekly", "label": "Weekly", "usedPercent": 95, "resetsAt": null })),
            ] }))],
        )],
        &LAPTOP,
    );
    let windows: Vec<(u32, Level)> = shown.sections[0]
        .windows
        .iter()
        .map(|w| (w.percent, w.level))
        .collect();
    assert_eq!(
        windows,
        [(0, Level::Ok), (100, Level::Out), (95, Level::High)]
    );
}

#[test]
fn a_machine_that_is_not_live_is_nowhere_on_the_page() {
    let mut old = machine("old", vec![]);
    old["problem"] = json!("can't say; upgrade this Machine");
    let shown = page(
        vec![
            machine("mk-laptop", vec![reading(json!({}))]),
            machine(
                "gone",
                vec![reading(json!({ "windows": [], "problem": EXPIRED }))],
            ),
            old,
            machine(
                "off",
                vec![chatgpt(
                    json!({ "account": null, "windows": [], "problem": "not logged in" }),
                )],
            ),
        ],
        &["mk-laptop"],
    );
    let on: Vec<&Vec<(String, Option<String>)>> =
        shown.sections.iter().map(|s| &s.machines).collect();
    assert_eq!(on, [&vec![("mk-laptop".to_string(), None)]]);
    assert!(shown.not_read.is_empty());
}

#[test]
fn opening_the_page_asks_each_machine_and_draws_a_meter_per_window_of_the_live_ones() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.open_page(Page::Usage);
    let mut runtime = runtime(app);
    assert_eq!(harness.fake.asked_of("usage").len(), 1);
    assert!(said(&runtime, "Asking each live Machine…"));
    let answer = json!([
        machine("vm", vec![reading(json!({ "windows": [window(json!({ "usedPercent": 72,
            "resetsAt": "2099-01-01T00:00:00Z" }))] }))]),
        { "profile": "local", "name": "mk-pc", "readings": [], "problem": "can't say; upgrade this Machine" },
    ]);
    harness.fake.answer("usage", Ok(answer));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    let tree = runtime.elements();
    let section = tree
        .iter()
        .find(|e| e.key.as_deref() == Some("usage-claude:org:acct"))
        .expect("the account's section");
    assert_eq!(
        section.label.as_deref(),
        Some("Claude · max · me@example.com")
    );
    let meter = tree
        .iter()
        .find(|e| e.key.as_deref() == Some("window-0:Session"))
        .expect("its window's meter");
    assert_eq!(
        (meter.role, meter.label.as_deref()),
        ("progressbar", Some("Session: 72%"))
    );
    assert!(said(&runtime, "mk-pc: can't say; upgrade this Machine"));
}

#[test]
fn the_page_shows_the_reading_the_minutely_ask_brings() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    let fresh = |percent: u32| {
        json!([machine(
            "vm",
            vec![reading(json!({ "windows": [window(json!({
            "usedPercent": percent, "resetsAt": "2099-01-01T00:00:00Z" }))] }))]
        )])
    };
    harness.fake.will_answer("usage", Ok(fresh(10)));
    app.open_page(Page::Usage);
    harness.fake.will_answer("usage", Ok(fresh(10)));
    app.ask_usage_when_due(0.0);
    let mut runtime = runtime(app);
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "Session: 10%"));
    harness.fake.will_answer("usage", Ok(fresh(64)));
    runtime.update(|app, _| app.ask_usage_when_due(30_000.0));
    assert_eq!(
        harness.fake.asked_of("usage").len(),
        2,
        "not asked again within the minute"
    );
    runtime.update(|app, _| app.ask_usage_when_due(61_000.0));
    settle(&harness, &mut runtime);
    runtime.frame_at(300.0);
    assert!(
        said(&runtime, "Session: 64%"),
        "a minute on, the fresh reading"
    );
}

fn usage_runtime(harness: &Harness<App>) -> rune::Runtime<App> {
    let mut app = flock_app(harness);
    app.board.clock = Some(NOW);
    app.open_page(Page::Usage);
    runtime(app)
}

fn meter_label(runtime: &rune::Runtime<App>, key: &str) -> Option<String> {
    runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key))
        .and_then(|e| e.label)
}

fn text_of(runtime: &rune::Runtime<App>, key: &str) -> Option<String> {
    runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key))
        .and_then(|e| e.text)
}

#[test]
fn a_session_used_faster_than_its_window_passes_reads_ahead_of_pace_and_a_slower_one_under() {
    let harness = Harness::<App>::new();
    let mut runtime = usage_runtime(&harness);
    harness.fake.answer(
        "usage",
        Ok(json!([machine(
            "vm",
            vec![reading(json!({ "windows": [
            window(json!({ "usedPercent": 60, "resetsAt": "2026-10-08T12:00:00Z" })),
            window(json!({ "usedPercent": 10, "resetsAt": "2026-10-08T09:00:00Z" })),
        ] }))]
        )])),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert_eq!(
        meter_label(&runtime, "window-0:Session").as_deref(),
        Some("Session: 60%, ahead of pace, 20% of the window has passed")
    );
    assert_eq!(
        meter_label(&runtime, "window-1:Session").as_deref(),
        Some("Session: 10%, under pace, 80% of the window has passed")
    );
    let ahead = text_of(&runtime, "pace-0:Session").unwrap_or_default();
    assert!(
        ahead.starts_with("resets ")
            && ahead.ends_with(" · ahead of pace: at this rate it runs out before it resets"),
        "the reset and the pace flow as one line: {ahead}"
    );
    let under = text_of(&runtime, "pace-1:Session").unwrap_or_default();
    assert!(
        under.starts_with("resets ") && under.ends_with(" · under pace"),
        "the reset and the pace flow as one line: {under}"
    );
}

#[test]
fn usage_leaves_room_for_the_page_title_with_the_sidebar_unfolded() {
    let accounts = json!([machine("vm", vec![reading(json!({})), chatgpt(json!({}))])]);
    check_toolbar(960.0, 224.0, accounts.clone());
    for width in [960.0, 1199.0, 1200.0, 1201.0] {
        check_toolbar(width, 360.0, accounts.clone());
    }
}

#[test]
fn two_named_accounts_leave_the_usage_title_clear_of_new_task() {
    let mut local = machine("mk-pc", vec![reading(json!({}))]);
    local["profile"] = json!("local");
    let office = reading(json!({"account": "org:office", "accountLabel": "office@example.com"}));
    let accounts = json!([local, machine("vm", vec![office])]);
    check_toolbar(960.0, 224.0, accounts.clone());
    check_toolbar(960.0, 360.0, accounts);
}

fn check_toolbar(width: f32, sidebar: f32, accounts: Value) {
    let harness = Harness::new();
    let mut runtime = usage_runtime(&harness);
    runtime.state.nav.rail = Some(false);
    runtime.state.nav.sidebar.set_width(sidebar);
    runtime.set_viewport((width, 720.0), 1.0);
    harness.fake.answer("usage", Ok(accounts));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    runtime.settle_all();
    runtime.frame(0.0);
    let ([x, _, w, _], _) = runtime.presented("crumb-here").unwrap();
    let ([start, _, _, _], _) = runtime.presented("new-task").unwrap();
    assert!(
        x + w <= start,
        "At {width} with sidebar {sidebar}, Usage ends at {}, New Task starts at {start}",
        x + w
    );
    let ([left, _, width, _], _) = runtime.presented("status").unwrap();
    let labels: Vec<_> = runtime
        .elements()
        .into_iter()
        .filter(|e| {
            e.key
                .as_deref()
                .is_some_and(|k| k.starts_with("toolbar-usage-"))
        })
        .collect();
    assert_eq!(labels.len(), 2);
    for label in labels {
        let [x, _, w, _] = label.rect;
        assert!(x >= left && w > 0.0 && x + w <= left + width);
    }
}

#[test]
fn a_window_of_kind_other_reads_no_pace() {
    let harness = Harness::<App>::new();
    let mut runtime = usage_runtime(&harness);
    harness.fake.answer(
        "usage",
        Ok(json!([machine(
            "vm",
            vec![reading(json!({ "windows": [
            window(json!({ "kind": "other", "label": "Credits", "usedPercent": 60,
                "resetsAt": "2026-10-08T12:00:00Z" })),
        ] }))]
        )])),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert_eq!(
        meter_label(&runtime, "window-0:Credits").as_deref(),
        Some("Credits: 60%")
    );
    assert_eq!(text_of(&runtime, "pace-0:Credits"), None);
}

const FOLD: &str = "What happens when an allowance runs out";

fn fold_open(runtime: &rune::Runtime<App>) -> Option<bool> {
    runtime
        .elements()
        .into_iter()
        .find(|e| e.role == "button" && e.label.as_deref() == Some(FOLD))
        .and_then(|e| e.expanded)
}

fn with_live_agent(runtime: &mut rune::Runtime<App>) {
    let snapshot = json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": { "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
            "protocol": 5, "herds": [], "seq": 1, "tasks": [{
            "id": "t1", "name": "Usage", "project": "content", "state": "active",
            "steps": [], "sentence": "Usage is under way.", "age": "5m", "drift": null,
            "held": null, "heldBy": null, "decision": null, "agents": [
                { "name": "build", "role": "implementer", "status": "working", "now": null,
                    "run": "run-1" },
                { "name": "plan", "role": "planner", "status": "ended", "now": null,
                    "run": "run-1" }],
            "children": [], "mr": null, "branch": null, "disposition": null, "landed": false,
            "ended": null, "mrState": null, "planReady": false, "offer": null, "run": "run-1",
            "runs": ["run-1"], "at": 0.0 }] },
    });
    runtime.update(|app, _| app.apply(serde_json::from_value(snapshot).unwrap()));
}

fn fallbacks(on: &[(&str, &str)]) -> Value {
    let fallbacks: Vec<Value> = on
        .iter()
        .map(|(on, from)| json!({ "run": "run-1", "agent": "build", "on": on, "from": from }))
        .collect();
    json!([{ "profile": "p-vm", "name": "vm", "problem": null, "fallbacks": fallbacks }])
}

fn read_fallbacks(harness: &Harness<App>, runtime: &mut rune::Runtime<App>, answer: Value) {
    runtime.update(|app, _| app.read_usage());
    harness.fake.answer("usage", Ok(json!([])));
    harness.fake.answer_newest("fallbacks", Ok(answer));
    settle(harness, runtime);
}

#[test]
fn the_fallback_fold_opens_by_itself_while_an_agent_is_on_its_last_fallback() {
    let harness = Harness::<App>::new();
    let mut runtime = usage_runtime(&harness);
    let setting = |value: Value| {
        json!({ "value": value, "at": "2026-10-08T07:00:00.000Z",
        "from": "vm", "differed": false })
    };
    harness.fake.push(
        "flockSettings",
        Ok(json!({ "settings": {
            "harness": setting(json!("claude")),
            "model": setting(json!("opus")),
            "fallbacks": setting(json!("codex")),
        } })),
    );
    with_live_agent(&mut runtime);
    read_fallbacks(&harness, &mut runtime, fallbacks(&[]));
    assert_eq!(
        harness.fake.asked_of("fallbacks").last(),
        Some(&json!({ "live": [{ "installation": "i-vm", "run": "run-1", "agents": ["build"] }] })),
        "the core is asked about each live agent, by its Run and Machine"
    );
    runtime.frame_at(100.0);
    assert_eq!(fold_open(&runtime), Some(false), "no agent has fallen back");
    read_fallbacks(
        &harness,
        &mut runtime,
        fallbacks(&[("codex/default", "claude/opus")]),
    );
    runtime.frame_at(200.0);
    assert_eq!(
        fold_open(&runtime),
        Some(true),
        "build is on codex, the last fallback, with nothing after it"
    );
    assert!(said(&runtime, "claude/opus"));
    assert!(said(
        &runtime,
        "build of run-1 is on codex/default, fallen back from claude/opus"
    ));
}

fn turn_fold(runtime: &mut rune::Runtime<App>, at: &mut f64) {
    tap_label(runtime, FOLD, at);
    *at += 100.0;
    runtime.invalidate();
    runtime.frame_at(*at);
}

#[test]
fn a_fold_turned_by_hand_still_opens_when_a_fallback_starts_and_closes_when_it_ends() {
    let harness = Harness::<App>::new();
    let mut runtime = usage_runtime(&harness);
    harness
        .fake
        .push("flockSettings", Ok(json!({ "settings": {} })));
    with_live_agent(&mut runtime);
    let mut at = 100.0;
    read_fallbacks(&harness, &mut runtime, fallbacks(&[]));
    runtime.frame_at(at);
    turn_fold(&mut runtime, &mut at);
    assert_eq!(
        fold_open(&runtime),
        Some(true),
        "opened by hand to read the chain"
    );
    read_fallbacks(
        &harness,
        &mut runtime,
        fallbacks(&[("codex/default", "claude/opus")]),
    );
    at += 100.0;
    runtime.frame_at(at);
    assert_eq!(fold_open(&runtime), Some(true), "a fallback started");
    turn_fold(&mut runtime, &mut at);
    assert_eq!(
        fold_open(&runtime),
        Some(false),
        "closed by hand during the fallback"
    );
    read_fallbacks(&harness, &mut runtime, fallbacks(&[]));
    at += 100.0;
    runtime.frame_at(at);
    assert_eq!(fold_open(&runtime), Some(false), "the fallback ended");
    read_fallbacks(
        &harness,
        &mut runtime,
        fallbacks(&[("codex/default", "claude/opus")]),
    );
    at += 100.0;
    runtime.frame_at(at);
    assert_eq!(fold_open(&runtime), Some(true), "another fallback started");
}

#[test]
fn an_older_fallback_read_answering_last_leaves_the_newer_one_shown() {
    let harness = Harness::<App>::new();
    let mut runtime = usage_runtime(&harness);
    harness
        .fake
        .push("flockSettings", Ok(json!({ "settings": {} })));
    with_live_agent(&mut runtime);
    runtime.update(|app, _| app.read_usage());
    runtime.update(|app, _| app.read_usage());
    harness.fake.answer_newest(
        "fallbacks",
        Ok(fallbacks(&[("codex/default", "claude/opus")])),
    );
    harness.fake.answer("fallbacks", Ok(fallbacks(&[])));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert_eq!(
        fold_open(&runtime),
        Some(true),
        "the newer read found build on a fallback"
    );
    assert!(said(
        &runtime,
        "build of run-1 is on codex/default, fallen back from claude/opus"
    ));
}
