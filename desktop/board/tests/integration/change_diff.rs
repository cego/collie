//! A change's diff on a Run's Diff tab, read from its forge on demand: opened from its merge
//! request, drawn with git's own renames and binaries, each file the forge leaves out said, and
//! the Run's own branch patch kept beside it with its own viewed files and drafts.

use crate::support;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::record::diff::To;
use collie_desktop_board::record::review::{Anchor, compose};
use collie_desktop_board::{App, view};
use collie_desktop_terminal::view::Tab;
use rune::{Env, Runtime};
use rune_kit::diff::{FileStatus, LineRange, LineRef, Side};
use serde_json::{Value, json};
use support::clock::FrameAt;

const FLOCK: &str = include_str!("../../../fixtures/flock.ndjson");
const URL: &str = "https://gitlab.example.com/mk/project/-/merge_requests/7";
const HEAD: &str = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const NEXT: &str = "2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c";

fn opened(harness: &Harness<App>) -> Runtime<App> {
    let mut app = App::default();
    for line in FLOCK.lines() {
        app.apply(serde_json::from_str(line).unwrap());
    }
    app.core = Some(harness.core.clone());
    app.go_to = Some(Box::new(|_, machine, _| Tab::new(None, machine, 100, 30)));
    let mut runtime = Runtime::new(
        app,
        view,
        (1400.0, 900.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime
}

fn settle(runtime: &mut Runtime<App>, harness: &Harness<App>, at: f64) {
    harness.settle(&mut runtime.state);
    runtime.update(|_, _| {});
    runtime.frame_at(at);
}

fn press(runtime: &mut Runtime<App>, key: &str, at: f64) {
    runtime.settle_all();
    runtime.frame(0.0);
    let (x, y) = runtime.find(key).unwrap_or_else(|| panic!("no {key}"));
    runtime.pointer_move(x, y);
    runtime.frame_at(at);
    runtime.pointer_down(x, y);
    runtime.frame_at(at + 30.0);
    runtime.pointer_up(x, y);
    runtime.frame_at(at + 60.0);
}

fn merge_request(head: &str) -> Value {
    json!({
        "_tag": "Details", "iid": "7", "project": "gitlab.example.com/mk/project",
        "title": "Cards", "state": "opened", "author": "mk", "assignees": [],
        "sourceBranch": "cards", "targetBranch": "main", "pipeline": "passed",
        "approvals": "0 of 1", "unresolved": false, "notes": 0.0, "headSha": head,
        "mergedSha": "", "updatedAt": 0.0, "url": URL
    })
}

fn detail(head: &str, branch: &[&str]) -> Value {
    let files: Vec<Value> = branch
        .iter()
        .map(|path| json!({"path": path, "status": "modified", "added": 1, "removed": 1}))
        .collect();
    json!({"detail": {
        "id": "r1", "dir": "/runs/r1", "title": "Build it", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0, "unstable": 0, "byCollie": 0},
            "slices": {"done": 0, "total": 0}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "diff": {"base": "abc", "live": true, "files": files},
        "mr": merge_request(head),
        "agents": [{"operation": "build", "agent": "build-1", "harness": "claude"}]
    }, "asOf": null, "bytes": 100})
}

fn branch_patch() -> String {
    "diff --git a/src/a.rs b/src/a.rs\n--- a/src/a.rs\n+++ b/src/a.rs\n@@ -1,3 +1,3 @@\n fn a() {}\n-old\n+branch\n fn b() {}\n".into()
}

fn changed(path: &str, said: &str) -> Value {
    let patch = format!(
        "diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1,3 +1,3 @@\n fn a() {{}}\n-old\n+{said}\n fn b() {{}}\n"
    );
    json!({"path": path, "oldPath": path, "status": "modified", "added": 1, "removed": 1,
        "patch": patch, "omitted": null})
}

fn change(head: &str, files: Vec<Value>, omitted: Value) -> Value {
    json!({"_tag": "ChangeDiff", "base": "b0", "start": "s0", "head": head, "files": files,
        "omitted": omitted})
}

/// The record open on `tab`, its merge request at `head`.
fn on(harness: &Harness<App>, tab: &'static str, head: &str) -> Runtime<App> {
    let mut runtime = opened(harness);
    runtime.update(|app, _| {
        app.open_record(
            "inst-build".into(),
            "r1".into(),
            "Build box".into(),
            Some(tab),
        )
    });
    harness
        .fake
        .push("runDetail", Ok(detail(head, &["src/a.rs"])));
    settle(&mut runtime, harness, 100.0);
    runtime
}

fn label_of(runtime: &Runtime<App>, key: &str) -> String {
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some(key))
        .and_then(|e| e.label)
        .unwrap_or_else(|| panic!("no {key}"))
}

fn said(runtime: &Runtime<App>, text: &str) -> bool {
    runtime.elements().iter().any(|e| {
        !e.exiting
            && (e.text.as_deref().is_some_and(|t| t.contains(text))
                || e.label.as_deref().is_some_and(|l| l.contains(text)))
    })
}

/// A comment on the shown diff's second new line of its first file.
fn comment(runtime: &mut Runtime<App>, words: &str) {
    runtime.update(|app, _| {
        let line = LineRef::new(Side::New, 2);
        app.choose_diff_lines(Some(LineRange {
            file: 0,
            start: line,
            end: line,
        }));
        app.diff.as_mut().unwrap().comment.text = words.into();
        app.add_diff_comment();
    });
}

fn drawn_notes(runtime: &Runtime<App>) -> Vec<String> {
    let tab = runtime.state.diff.as_ref().unwrap();
    tab.state
        .annotations()
        .iter()
        .map(|a| a.id.clone())
        .collect()
}

fn drafts(runtime: &Runtime<App>) -> Vec<collie_desktop_board::record::review::Draft> {
    runtime
        .state
        .record
        .drafts
        .get(&("inst-build".to_string(), "r1".to_string()))
        .cloned()
        .unwrap_or_default()
}

#[test]
fn a_merge_requests_diff_opens_from_its_tab_with_renames_binaries_and_what_the_forge_left_out() {
    let harness = Harness::<App>::new();
    let mut runtime = on(&harness, "mr", HEAD);
    press(&mut runtime, "mr-diff", 200.0);
    assert_eq!(
        harness.fake.asked_of("changeDiff"),
        vec![json!({"installation": "inst-build", "runId": "r1", "mr": URL, "head": HEAD})]
    );
    assert_eq!(runtime.state.record_tab(), "diff");
    assert!(said(&runtime, "Reading !7 at 1a2b3c4…"));

    let files = vec![
        changed("src/a.rs", "new"),
        json!({"path": "src/moved.rs", "oldPath": "src/old.rs", "status": "renamed", "added": 0,
            "removed": 0, "omitted": null,
            "patch": "diff --git a/src/old.rs b/src/moved.rs\nrename from src/old.rs\nrename to src/moved.rs\n"}),
        json!({"path": "logo.png", "oldPath": "logo.png", "status": "modified", "added": null,
            "removed": null, "omitted": null,
            "patch": "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n"}),
        json!({"path": "big.json", "oldPath": "big.json", "status": "modified", "added": null,
            "removed": null, "patch": "diff --git a/big.json b/big.json\n",
            "omitted": "GitLab does not show this file's diff: it is too large"}),
    ];
    harness.fake.answer(
        "changeDiff",
        Ok(change(
            HEAD,
            files,
            json!("GitLab stopped collecting this version's files at its limit, of 1000+ changes"),
        )),
    );
    settle(&mut runtime, &harness, 300.0);
    assert!(said(
        &runtime,
        "GitLab stopped collecting this version's files"
    ));
    assert!(!said(&runtime, "Reading !7"));
    let big = label_of(&runtime, "tree-file-big.json");
    assert!(
        big.contains("GitLab does not show this file's diff: it is too large")
            && big.contains("not shown"),
        "{big}"
    );
    assert!(label_of(&runtime, "tree-file-logo.png").contains("binary"));
    let tab = runtime.state.diff.as_ref().unwrap();
    let drawn = |path: &str| &tab.state.files()[tab.state.file_index(path).unwrap()];
    let moved = drawn("src/moved.rs");
    assert_eq!(moved.status, FileStatus::Renamed);
    assert_eq!(moved.old_path.as_deref(), Some("src/old.rs"));
    assert!(drawn("logo.png").binary);
    assert_eq!(drawn("src/a.rs").hunks.len(), 1);
    assert!(
        harness.fake.asked_of("runFile").is_empty(),
        "a change's patches come whole with it"
    );
}

#[test]
fn a_change_the_forge_cannot_show_says_why() {
    let harness = Harness::<App>::new();
    let mut runtime = on(&harness, "mr", HEAD);
    press(&mut runtime, "mr-diff", 200.0);
    harness.fake.answer(
        "changeDiff",
        Ok(json!({"_tag": "Unavailable",
            "reason": "GitLab keeps no version of gitlab.example.com/mk/project!7 at 1a2b3c4"})),
    );
    settle(&mut runtime, &harness, 300.0);
    assert!(said(
        &runtime,
        "GitLab keeps no version of gitlab.example.com/mk/project!7"
    ));
}

#[test]
fn the_branch_patch_and_each_head_of_the_change_keep_their_own_viewed_files_and_drafts() {
    let harness = Harness::<App>::new();
    let mut runtime = on(&harness, "diff", HEAD);
    let content = branch_patch();
    harness.fake.answer(
        "runFile",
        Ok(json!({"ref": "diff:src/a.rs", "encoding": "utf8", "content": content, "size": content.len()})),
    );
    settle(&mut runtime, &harness, 200.0);
    comment(&mut runtime, "on the branch");
    runtime.update(|app, _| app.toggle_viewed("src/a.rs"));
    runtime.frame_at(250.0);
    let branch_row = label_of(&runtime, "tree-file-src/a.rs");
    assert!(
        branch_row.contains("viewed") && branch_row.contains("1 drafts"),
        "{branch_row}"
    );

    runtime.update(|app, _| app.show_tab("mr"));
    runtime.frame_at(300.0);
    press(&mut runtime, "mr-diff", 400.0);
    harness.fake.answer(
        "changeDiff",
        Ok(change(
            HEAD,
            vec![changed("src/a.rs", "change")],
            Value::Null,
        )),
    );
    settle(&mut runtime, &harness, 500.0);
    let change_row = label_of(&runtime, "tree-file-src/a.rs");
    assert!(
        !change_row.contains("viewed") && !change_row.contains("drafts"),
        "the branch's ticks and drafts are not the change's: {change_row}"
    );
    comment(&mut runtime, "on the change");
    runtime.update(|app, _| app.toggle_viewed("src/a.rs"));
    runtime.frame_at(550.0);
    let on_change = drafts(&runtime);
    assert_eq!(drawn_notes(&runtime), vec![on_change[1].id.clone()]);
    assert!(
        matches!(&on_change[1].anchor, Anchor::Diff { of: Some(c), .. } if c.head == HEAD && c.mr == URL)
    );
    assert!(compose(&on_change, false).contains(&format!("`src/a.rs:2` in {URL} at {HEAD}")));

    runtime.update(|app, _| app.show_diff_source(false));
    runtime.frame_at(600.0);
    let back = label_of(&runtime, "tree-file-src/a.rs");
    assert!(
        back.contains("viewed") && back.contains("1 drafts"),
        "{back}"
    );
    assert_eq!(
        harness.fake.asked_of("runFile").len(),
        1,
        "the branch patch is kept, not read again"
    );
    assert_eq!(drawn_notes(&runtime), vec![on_change[0].id.clone()]);
    let tab = runtime.state.diff.as_ref().unwrap();
    assert!(tab.source.is_none());
    assert!(
        tab.state.files()[0].hunks[0]
            .lines
            .iter()
            .any(|l| l.text == "branch")
    );

    runtime.update(|app, _| app.show_diff_source(true));
    runtime.frame_at(650.0);
    assert_eq!(
        harness.fake.asked_of("changeDiff").len(),
        2,
        "the kept change is read again before it is shown"
    );
    harness.fake.answer(
        "changeDiff",
        Ok(change(
            HEAD,
            vec![changed("src/a.rs", "change")],
            Value::Null,
        )),
    );
    settle(&mut runtime, &harness, 660.0);
    let again = label_of(&runtime, "tree-file-src/a.rs");
    assert!(
        again.contains("viewed") && again.contains("1 drafts"),
        "{again}"
    );

    harness
        .fake
        .push("runDetail", Ok(detail(NEXT, &["src/a.rs", "src/c.rs"])));
    settle(&mut runtime, &harness, 700.0);
    let shown = runtime.state.diff.as_ref().unwrap();
    assert_eq!(
        shown.source.as_ref().map(|c| c.head.as_str()),
        Some(HEAD),
        "the Run's patch changing leaves the change shown"
    );
    runtime.update(|app, _| app.show_tab("mr"));
    runtime.frame_at(750.0);
    press(&mut runtime, "mr-diff", 800.0);
    assert_eq!(harness.fake.asked_of("changeDiff")[2]["head"], json!(NEXT));
    harness.fake.answer(
        "changeDiff",
        Ok(change(
            NEXT,
            vec![changed("src/a.rs", "next"), changed("src/b.rs", "more")],
            Value::Null,
        )),
    );
    settle(&mut runtime, &harness, 900.0);
    let next = label_of(&runtime, "tree-file-src/a.rs");
    assert!(
        !next.contains("drafts"),
        "a draft stays on the head it was made on: {next}"
    );
    assert_eq!(drafts(&runtime).len(), 2, "and is kept to send");
    assert!(drawn_notes(&runtime).is_empty());

    runtime.update(|app, _| app.show_diff_source(false));
    runtime.frame_at(1000.0);
    let branch = label_of(&runtime, "tree-file-src/a.rs");
    assert!(
        branch.contains("viewed") && branch.contains("1 drafts"),
        "{branch}"
    );
    label_of(&runtime, "tree-file-src/c.rs");
    assert!(runtime.state.diff.as_ref().unwrap().source.is_none());
}

#[test]
fn a_kept_change_is_asked_again_before_it_is_shown_again_and_shows_no_patch_until_answered() {
    let harness = Harness::<App>::new();
    let mut runtime = on(&harness, "mr", HEAD);
    press(&mut runtime, "mr-diff", 200.0);
    harness.fake.answer(
        "changeDiff",
        Ok(change(
            HEAD,
            vec![changed("src/a.rs", "change")],
            Value::Null,
        )),
    );
    settle(&mut runtime, &harness, 300.0);
    comment(&mut runtime, "on the change");
    runtime.update(|app, _| app.toggle_viewed("src/a.rs"));
    runtime.frame_at(350.0);

    runtime.update(|app, _| app.show_diff_source(false));
    runtime.update(|app, _| app.show_diff_source(true));
    runtime.frame_at(400.0);
    assert_eq!(
        harness.fake.asked_of("changeDiff").len(),
        2,
        "a kept change is read again, as the Machine's login of now"
    );
    assert_eq!(harness.fake.asked_of("changeDiff")[1]["head"], json!(HEAD));
    let tab = runtime.state.diff.as_ref().unwrap();
    assert!(
        tab.state.files().is_empty(),
        "the kept patch is not shown before the host answers"
    );
    assert!(said(&runtime, "Reading !7 at 1a2b3c4…"));
    harness.fake.answer(
        "changeDiff",
        Ok(change(
            HEAD,
            vec![changed("src/a.rs", "change")],
            Value::Null,
        )),
    );
    settle(&mut runtime, &harness, 500.0);
    let row = label_of(&runtime, "tree-file-src/a.rs");
    assert!(
        row.contains("viewed") && row.contains("1 drafts"),
        "its ticks and drafts are kept: {row}"
    );
    assert_eq!(drawn_notes(&runtime).len(), 1);

    runtime.update(|app, _| app.show_tab("mr"));
    runtime.frame_at(550.0);
    press(&mut runtime, "mr-diff", 600.0);
    assert_eq!(harness.fake.asked_of("changeDiff").len(), 3);
    harness.fake.answer(
        "changeDiff",
        Ok(json!({"_tag": "Unavailable",
            "reason": "You cannot read gitlab.example.com/mk/project as tester"})),
    );
    settle(&mut runtime, &harness, 700.0);
    assert!(said(
        &runtime,
        "You cannot read gitlab.example.com/mk/project as tester"
    ));
    let tab = runtime.state.diff.as_ref().unwrap();
    assert!(
        tab.state.files().is_empty(),
        "an Unavailable answer drops the kept patch"
    );
    assert!(tab.patches.is_empty());
}

#[test]
fn an_answer_to_an_earlier_ask_of_the_same_change_is_not_shown() {
    let harness = Harness::<App>::new();
    let mut runtime = on(&harness, "mr", HEAD);
    press(&mut runtime, "mr-diff", 200.0);
    runtime.update(|app, _| app.show_tab("mr"));
    runtime.frame_at(250.0);
    press(&mut runtime, "mr-diff", 300.0);
    assert_eq!(harness.fake.asked_of("changeDiff").len(), 2);

    harness.fake.answer(
        "changeDiff",
        Ok(change(
            HEAD,
            vec![changed("src/a.rs", "stale")],
            Value::Null,
        )),
    );
    settle(&mut runtime, &harness, 400.0);
    let tab = runtime.state.diff.as_ref().unwrap();
    assert!(
        tab.state.files().is_empty(),
        "the earlier answer is dropped"
    );
    assert!(said(&runtime, "Reading !7 at 1a2b3c4…"));

    harness.fake.answer(
        "changeDiff",
        Ok(change(
            HEAD,
            vec![changed("src/a.rs", "fresh")],
            Value::Null,
        )),
    );
    settle(&mut runtime, &harness, 500.0);
    let tab = runtime.state.diff.as_ref().unwrap();
    let lines: Vec<&str> = tab.state.files()[0].hunks[0]
        .lines
        .iter()
        .map(|l| l.text.as_str())
        .collect();
    assert!(
        lines.contains(&"fresh") && !lines.contains(&"stale"),
        "{lines:?}"
    );
}
fn ship_offers() -> Value {
    json!([
        {"id": "stage", "title": "Stage", "workflow": "stage", "arguments": null,
            "kind": "follow-up", "primary": false, "unavailable": null},
        {"id": "release", "title": "Release", "workflow": "release", "arguments": null,
            "kind": "follow-up", "primary": true, "unavailable": null, "ships": "release",
            "confirm": "Release waits until the merge request is approved, then asks for your go."}
    ])
}

/// The change read at `HEAD` on its tab, with what the Run offers for it.
fn change_shown(harness: &Harness<App>) -> Runtime<App> {
    let mut runtime = on(harness, "mr", HEAD);
    press(&mut runtime, "mr-diff", 200.0);
    harness.fake.answer(
        "changeDiff",
        Ok(change(HEAD, vec![changed("src/a.rs", "new")], Value::Null)),
    );
    harness.fake.answer("offers", Ok(ship_offers()));
    settle(&mut runtime, harness, 300.0);
    runtime
}

#[test]
fn a_change_is_released_from_its_tab_at_the_head_it_shows_and_a_repeat_is_the_same_request() {
    let harness = Harness::<App>::new();
    let mut runtime = change_shown(&harness);
    assert_eq!(
        harness.fake.asked_of("offers"),
        [json!({"installation": "inst-build", "runId": "r1"})]
    );
    assert!(
        runtime.find("diff-ship-stage").is_none(),
        "an offer that does not ship the change is not drawn on it"
    );
    assert_eq!(
        label_of(&runtime, "diff-ship-release"),
        "Release !7 at 1a2b3c4"
    );
    press(&mut runtime, "diff-ship-release", 400.0);
    assert_eq!(
        harness.fake.asked_of("offers").len(),
        2,
        "the offer is read afresh before it is confirmed"
    );
    harness.fake.answer("offers", Ok(ship_offers()));
    settle(&mut runtime, &harness, 500.0);
    assert_eq!(
        runtime.state.record_tab(),
        "diff",
        "it is confirmed on the change"
    );
    assert!(said(
        &runtime,
        "Release waits until the merge request is approved"
    ));
    assert!(said(&runtime, "For !7 at 1a2b3c4, the head shown here."));
    assert!(
        harness.fake.asked_of("act").is_empty(),
        "nothing is started before its yes"
    );
    press(&mut runtime, "offer-start", 600.0);
    let first = harness.fake.asked_of("act")[0].clone();
    assert_eq!(first["action"]["_tag"], "Invoke");
    assert_eq!(first["action"]["offer"], "release");
    assert_eq!(first["action"]["runId"], "r1");
    assert_eq!(first["action"]["head"], json!(HEAD));
    harness.fake.answer("act", Ok(json!("Started release r2")));
    settle(&mut runtime, &harness, 700.0);

    press(&mut runtime, "diff-ship-release", 800.0);
    harness.fake.answer("offers", Ok(ship_offers()));
    settle(&mut runtime, &harness, 900.0);
    press(&mut runtime, "offer-start", 1000.0);
    let again = harness.fake.asked_of("act")[1].clone();
    assert_eq!(again["action"]["head"], json!(HEAD));
    assert_eq!(
        again["request"], first["request"],
        "a Release at the same head is the same request, so the host starts it once"
    );
}

#[test]
fn a_push_while_a_release_is_confirmed_says_the_change_moved_and_starts_nothing() {
    let harness = Harness::<App>::new();
    let mut runtime = change_shown(&harness);
    press(&mut runtime, "diff-ship-release", 400.0);
    harness.fake.answer("offers", Ok(ship_offers()));
    settle(&mut runtime, &harness, 500.0);
    harness
        .fake
        .push("runDetail", Ok(detail(NEXT, &["src/a.rs"])));
    settle(&mut runtime, &harness, 600.0);
    assert!(said(
        &runtime,
        "!7 is at 2b3c4d5 now, not at 1a2b3c4 as reviewed. Read the change again first."
    ));
    press(&mut runtime, "offer-start", 700.0);
    assert!(
        harness.fake.asked_of("act").is_empty(),
        "a moved change is not released at the head no one read"
    );
}

#[test]
fn a_change_the_forge_could_not_show_offers_no_release() {
    let harness = Harness::<App>::new();
    let mut runtime = on(&harness, "mr", HEAD);
    press(&mut runtime, "mr-diff", 200.0);
    harness.fake.answer(
        "changeDiff",
        Ok(json!({"_tag": "Unavailable", "reason": "GitLab keeps no version of it"})),
    );
    harness.fake.answer("offers", Ok(ship_offers()));
    settle(&mut runtime, &harness, 300.0);
    assert!(runtime.find("diff-ship-release").is_none());
}

fn note(author: &str, body: &str) -> Value {
    json!({"id": format!("n-{author}"), "author": author, "at": "2026-12-01T10:00:00Z",
        "body": body, "key": null})
}

fn threads(can_start: bool, threads: Vec<Value>) -> Value {
    json!({"_tag": "ChangeThreads", "canStart": can_start, "threads": threads})
}

fn on_line(id: &str, revision: &str, side: &str, line: i64, end: i64, notes: Vec<Value>) -> Value {
    json!({"id": id, "revision": revision, "path": "src/a.rs", "oldPath": "src/a.rs",
        "side": side, "line": line, "end": end, "resolvable": true, "resolved": false,
        "canReply": true, "canResolve": true, "notes": notes})
}

/// The change read at `HEAD`, its threads still to be answered.
fn change_open(harness: &Harness<App>) -> Runtime<App> {
    let mut runtime = on(harness, "mr", HEAD);
    press(&mut runtime, "mr-diff", 200.0);
    harness.fake.answer(
        "changeDiff",
        Ok(change(HEAD, vec![changed("src/a.rs", "new")], Value::Null)),
    );
    harness.fake.answer("offers", Ok(json!([])));
    runtime
}

fn threads_placed(runtime: &Runtime<App>) -> Vec<(String, usize, LineRef)> {
    let tab = runtime.state.diff.as_ref().unwrap();
    tab.state
        .annotations()
        .iter()
        .filter(|a| a.id.starts_with("thread:"))
        .map(|a| (a.id.clone(), a.file, a.at))
        .collect()
}

#[test]
fn a_changes_threads_are_read_with_it_and_drawn_on_their_lines_or_said_where_they_are() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    assert_eq!(
        harness.fake.asked_of("changeThreads"),
        [json!({"installation": "inst-build", "runId": "r1", "mr": URL})]
    );
    let mut read_only = on_line(
        "t1",
        HEAD,
        "old",
        2,
        2,
        vec![note("ana", "Why drop old?"), note("mk", "It was dead.")],
    );
    read_only["canReply"] = json!(false);
    read_only["canResolve"] = json!(false);
    let mut earlier = on_line("t2", OLD, "new", 2, 3, vec![note("bo", "Typo here")]);
    earlier["resolved"] = json!(true);
    let general = json!({"id": "t3", "revision": null, "path": null, "oldPath": null,
        "side": null, "line": null, "end": null, "resolvable": false, "resolved": false,
        "canReply": true, "canResolve": false, "notes": [note("cy", "Looks good")]});
    harness.fake.answer(
        "changeThreads",
        Ok(threads(false, vec![read_only, earlier, general])),
    );
    settle(&mut runtime, &harness, 300.0);
    let at = {
        let tab = runtime.state.diff.as_ref().unwrap();
        tab.state.file_index("src/a.rs").unwrap()
    };
    assert_eq!(
        threads_placed(&runtime),
        [("thread:t1".to_string(), at, LineRef::new(Side::Old, 2))],
        "only a thread on the head shown is placed on its lines"
    );
    let first = label_of(&runtime, "thread-t1");
    assert!(
        first.contains("ana") && first.contains("unresolved"),
        "{first}"
    );
    assert!(said(&runtime, "Why drop old?") && said(&runtime, "It was dead."));
    assert!(said(
        &runtime,
        "You can read this thread, not reply to it or resolve it."
    ));
    assert!(said(
        &runtime,
        "src/a.rs lines 2–3 at 0f0e0d0, not the head shown"
    ));
    assert!(label_of(&runtime, "thread-t2").contains("resolved"));
    assert!(said(&runtime, "Typo here"));
    assert!(said(&runtime, "On the change") && said(&runtime, "Looks good"));
    assert!(said(
        &runtime,
        "You can read this change's threads, not start one."
    ));
}

#[test]
fn threads_that_could_not_be_read_are_said_unread_never_as_none() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness.fake.answer(
        "changeThreads",
        Ok(json!({"_tag": "Unavailable", "reason": "vm-mk is not connected"})),
    );
    settle(&mut runtime, &harness, 300.0);
    assert!(said(
        &runtime,
        "The change's threads could not be read: vm-mk is not connected"
    ));
    assert!(threads_placed(&runtime).is_empty());
}

#[test]
fn an_answer_to_an_earlier_read_of_the_threads_is_not_shown() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    runtime.update(|app, _| app.show_diff_source(false));
    runtime.update(|app, _| app.show_diff_source(true));
    runtime.frame_at(300.0);
    assert_eq!(harness.fake.asked_of("changeThreads").len(), 2);
    harness.fake.answer(
        "changeThreads",
        Ok(threads(
            true,
            vec![on_line(
                "stale",
                HEAD,
                "new",
                2,
                2,
                vec![note("ana", "stale")],
            )],
        )),
    );
    harness.fake.answer(
        "changeDiff",
        Ok(change(HEAD, vec![changed("src/a.rs", "new")], Value::Null)),
    );
    harness.fake.answer(
        "changeThreads",
        Ok(threads(
            true,
            vec![on_line(
                "fresh",
                HEAD,
                "new",
                2,
                2,
                vec![note("ana", "fresh")],
            )],
        )),
    );
    settle(&mut runtime, &harness, 400.0);
    let ids: Vec<String> = threads_placed(&runtime).into_iter().map(|t| t.0).collect();
    assert_eq!(ids, ["thread:fresh"]);
}

/// Lines of the shown change chosen, and words typed for `to`.
fn writing(runtime: &mut Runtime<App>, to: To, side: Side, line: u32, words: &str) {
    runtime.update(|app, _| {
        let at = LineRef::new(side, line);
        app.choose_diff_lines(Some(LineRange {
            file: 0,
            start: at,
            end: at,
        }));
        app.comment_to(to);
        app.diff.as_mut().unwrap().comment.text = words.into();
    });
}

#[test]
fn a_thread_is_posted_on_the_lines_chosen_with_its_key_kept_until_the_forge_has_it() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness
        .fake
        .answer("changeThreads", Ok(threads(true, vec![])));
    settle(&mut runtime, &harness, 300.0);
    writing(&mut runtime, To::Thread, Side::Old, 2, "Keep this line");
    runtime.frame_at(350.0);
    let composer = label_of(&runtime, "diff-composer");
    assert!(
        composer.contains("a thread on !7 as your forge login"),
        "{composer}"
    );
    press(&mut runtime, "add-comment", 400.0);
    let first = harness.fake.asked_of("changeThreadWrite")[0].clone();
    let key = first["write"]["key"].as_str().unwrap().to_string();
    assert!(!key.is_empty());
    assert_eq!(
        first,
        json!({"installation": "inst-build", "runId": "r1", "mr": URL, "write": {
            "_tag": "StartThread", "key": key, "base": "b0", "start": "s0", "head": HEAD,
            "path": "src/a.rs", "oldPath": "src/a.rs",
            "from": {"old": 2, "new": 2, "side": "old"}, "to": {"old": 2, "new": 2, "side": "old"},
            "body": "Keep this line"}})
    );
    assert!(
        drafts(&runtime).is_empty(),
        "a thread is not a private draft"
    );
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "WriteRefused", "reason": "GitLab refused it: 403", "transient": false})),
    );
    settle(&mut runtime, &harness, 500.0);
    assert!(said(&runtime, "Not posted: GitLab refused it: 403"));
    assert!(
        said(&runtime, "Keep this line"),
        "the words stay until the forge has them"
    );
    press(&mut runtime, &format!("post-again-{key}"), 600.0);
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "WriteUnknown", "reason": "GitLab did not answer"})),
    );
    settle(&mut runtime, &harness, 700.0);
    assert!(said(
        &runtime,
        "May have landed; Collie checks before sending again."
    ));
    press(&mut runtime, &format!("post-again-{key}"), 800.0);
    let writes = harness.fake.asked_of("changeThreadWrite");
    assert_eq!(writes.len(), 3);
    assert!(
        writes.iter().all(|w| w["write"]["key"] == json!(key)),
        "every try carries the key made with the draft"
    );
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "Written", "thread": "t9", "reconciled": true})),
    );
    settle(&mut runtime, &harness, 900.0);
    assert!(!said(&runtime, "Keep this line"));
    assert_eq!(
        harness.fake.asked_of("changeThreads").len(),
        2,
        "the threads are read again once it is written"
    );
}

#[test]
fn a_comment_posted_to_the_task_says_where_it_is_and_carries_no_private_draft() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness
        .fake
        .answer("changeThreads", Ok(threads(true, vec![])));
    settle(&mut runtime, &harness, 300.0);
    runtime.update(|app, _| app.record.open.as_mut().unwrap().task = Some("t1".into()));
    comment(&mut runtime, "private words");
    writing(&mut runtime, To::Task, Side::New, 2, "Shared words");
    runtime.frame_at(350.0);
    assert!(label_of(&runtime, "diff-composer").contains("the Task's Activity"));
    press(&mut runtime, "add-comment", 400.0);
    let posted = harness.fake.asked_of("act")[0]["action"].clone();
    assert_eq!(posted["_tag"], "TaskPost");
    assert_eq!(posted["task"], "t1");
    let text = posted["text"].as_str().unwrap();
    assert!(
        text.contains("On src/a.rs, line 2, in !7 at 1a2b3c4")
            && text.contains("> new")
            && text.ends_with("Shared words"),
        "{text}"
    );
    assert!(!text.contains("private words"));
    assert_eq!(drafts(&runtime).len(), 1, "the private draft stays");
    assert!(harness.fake.asked_of("changeThreadWrite").is_empty());
}

#[test]
fn a_destination_the_login_or_record_cannot_take_is_not_offered() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness
        .fake
        .answer("changeThreads", Ok(threads(false, vec![])));
    settle(&mut runtime, &harness, 300.0);
    assert_eq!(runtime.state.comment_destinations(), [To::Private]);
    writing(&mut runtime, To::Thread, Side::New, 2, "words");
    press(&mut runtime, "add-comment", 400.0);
    assert!(harness.fake.asked_of("changeThreadWrite").is_empty());
    assert_eq!(drafts(&runtime).len(), 1, "it is kept as a private draft");
}

#[test]
fn a_reply_goes_to_its_thread_with_its_key_kept_until_the_forge_has_it() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness.fake.answer(
        "changeThreads",
        Ok(threads(
            true,
            vec![on_line(
                "t1",
                HEAD,
                "old",
                2,
                2,
                vec![note("ana", "Why drop old?")],
            )],
        )),
    );
    settle(&mut runtime, &harness, 300.0);
    assert_eq!(label_of(&runtime, "reply-t1"), "Reply to ana's thread");
    press(&mut runtime, "reply-t1", 400.0);
    runtime.update(|app, _| {
        app.diff.as_mut().unwrap().replying.as_mut().unwrap().1.text = "It was dead code.".into()
    });
    press(&mut runtime, "send-reply-t1", 500.0);
    let first = harness.fake.asked_of("changeThreadWrite")[0].clone();
    let key = first["write"]["key"].as_str().unwrap().to_string();
    assert_eq!(
        first,
        json!({"installation": "inst-build", "runId": "r1", "mr": URL, "write": {
            "_tag": "ReplyThread", "key": key, "thread": "t1", "body": "It was dead code."}})
    );
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "WriteUnknown", "reason": "GitLab did not answer"})),
    );
    settle(&mut runtime, &harness, 600.0);
    assert!(said(
        &runtime,
        "May have landed; Collie checks before sending again."
    ));
    assert!(said(&runtime, "It was dead code."));
    press(&mut runtime, &format!("post-again-{key}"), 700.0);
    assert_eq!(
        harness.fake.asked_of("changeThreadWrite")[1]["write"]["key"],
        json!(key)
    );
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "Written", "thread": "t1", "reconciled": true})),
    );
    settle(&mut runtime, &harness, 800.0);
    assert!(!said(&runtime, "May have landed"));
    assert_eq!(harness.fake.asked_of("changeThreads").len(), 2);
}

#[test]
fn a_thread_is_resolved_and_reopened_and_each_result_is_said_once() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness.fake.answer(
        "changeThreads",
        Ok(threads(
            true,
            vec![on_line(
                "t1",
                HEAD,
                "old",
                2,
                2,
                vec![note("ana", "Why drop old?")],
            )],
        )),
    );
    settle(&mut runtime, &harness, 300.0);
    press(&mut runtime, "resolve-t1", 400.0);
    assert_eq!(
        harness.fake.asked_of("changeThreadWrite")[0]["write"],
        json!({"_tag": "ResolveThread", "thread": "t1", "resolved": true})
    );
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "WriteRefused", "reason": "GitLab refused it: 403", "transient": false})),
    );
    settle(&mut runtime, &harness, 500.0);
    assert!(said(&runtime, "Not resolved: GitLab refused it: 403"));
    press(&mut runtime, "resolve-t1", 600.0);
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "Written", "thread": "t1", "reconciled": false})),
    );
    settle(&mut runtime, &harness, 700.0);
    assert!(said(&runtime, "Resolved ana's thread."));
    assert_eq!(harness.fake.asked_of("changeThreads").len(), 2);
    let mut resolved = on_line("t1", HEAD, "old", 2, 2, vec![note("ana", "Why drop old?")]);
    resolved["resolved"] = json!(true);
    harness
        .fake
        .answer("changeThreads", Ok(threads(true, vec![resolved])));
    settle(&mut runtime, &harness, 800.0);
    assert!(runtime.find("resolve-t1").is_none());
    press(&mut runtime, "reopen-t1", 900.0);
    assert_eq!(
        harness.fake.asked_of("changeThreadWrite")[2]["write"],
        json!({"_tag": "ResolveThread", "thread": "t1", "resolved": false})
    );
}

#[test]
fn a_thread_the_login_may_only_read_offers_no_reply_or_resolve() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    let mut read_only = on_line("t1", HEAD, "old", 2, 2, vec![note("ana", "Why drop old?")]);
    read_only["canReply"] = json!(false);
    read_only["canResolve"] = json!(false);
    harness
        .fake
        .answer("changeThreads", Ok(threads(true, vec![read_only])));
    settle(&mut runtime, &harness, 300.0);
    assert!(said(&runtime, "Why drop old?"));
    assert!(runtime.find("reply-t1").is_none() && runtime.find("resolve-t1").is_none());
}

#[test]
fn a_thread_on_lines_not_in_the_changes_patch_says_why_and_keeps_the_words() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness
        .fake
        .answer("changeThreads", Ok(threads(true, vec![])));
    settle(&mut runtime, &harness, 300.0);
    writing(&mut runtime, To::Thread, Side::Old, 2, "About this");
    runtime.update(|app, _| {
        if let Some(Anchor::Diff { first, last, .. }) = &mut app.diff.as_mut().unwrap().writing {
            (*first, *last) = (9, 9);
        }
    });
    press(&mut runtime, "add-comment", 400.0);
    assert!(harness.fake.asked_of("changeThreadWrite").is_empty());
    assert!(said(
        &runtime,
        "is not in !7's patch, so the forge cannot place a thread on it"
    ));
    assert_eq!(
        runtime.state.diff.as_ref().unwrap().comment.text,
        "About this"
    );
}

const OLD: &str = "0f0e0d0c0b0a09080706050403020100ffeeddcc";

/// The record open on Review, its one finding recorded on the old side at `OLD`, its merge
/// request since pushed to `HEAD`.
fn on_finding(harness: &Harness<App>) -> Runtime<App> {
    let mut runtime = opened(harness);
    runtime.update(|app, _| {
        app.open_record(
            "inst-build".into(),
            "r1".into(),
            "Build box".into(),
            Some("review"),
        )
    });
    let mut read = detail(HEAD, &["src/a.rs"]);
    read["detail"]["findings"] = json!([{"severity": "major", "title": "Drops the refund",
        "file": "src/ledger.rs", "line": 2.0, "end": 2.0, "side": "old", "quote": "refund(id)",
        "detail": null, "head": OLD}]);
    read["detail"]["reviewed"] = json!(URL);
    harness.fake.push("runDetail", Ok(read));
    settle(&mut runtime, harness, 100.0);
    runtime
}

fn read_now(harness: &Harness<App>) -> bool {
    harness
        .fake
        .asked_of("runFile")
        .iter()
        .any(|asked| asked["ref"] == json!("file:src/ledger.rs"))
}

#[test]
fn a_finding_opens_its_change_at_the_head_reviewed_on_the_side_and_lines_recorded_and_back_returns_to_it()
 {
    let harness = Harness::<App>::new();
    let mut runtime = on_finding(&harness);
    assert!(label_of(&runtime, "finding-go-0").contains("src/ledger.rs:2 at 0f0e0d0"));
    press(&mut runtime, "finding-go-0", 200.0);
    assert_eq!(
        harness.fake.asked_of("changeDiff"),
        vec![json!({"installation": "inst-build", "runId": "r1", "mr": URL, "head": OLD})]
    );
    assert_eq!(runtime.state.record_tab(), "diff");
    harness.fake.answer(
        "changeDiff",
        Ok(change(
            OLD,
            vec![changed("src/a.rs", "x"), changed("src/ledger.rs", "new")],
            Value::Null,
        )),
    );
    settle(&mut runtime, &harness, 300.0);
    runtime.frame_at(350.0);
    let tab = runtime.state.diff.as_ref().unwrap();
    let file = tab.state.file_index("src/ledger.rs").unwrap();
    let at = LineRef::new(Side::Old, 2);
    assert_eq!(
        tab.state.selection(),
        Some(LineRange {
            file,
            start: at,
            end: at
        })
    );
    assert!(!tab.land, "it is scrolled to once it is laid out");
    assert!(!said(&runtime, "Recorded at"));
    assert!(!read_now(&harness));

    runtime.update(|app, tx| app.go_back(tx));
    runtime.frame_at(400.0);
    assert_eq!(runtime.state.record_tab(), "review");
    assert!(
        runtime.state.record.open.is_some(),
        "Back stays on the record"
    );
}

#[test]
fn a_finding_whose_revision_cannot_be_read_says_where_it_was_recorded_and_never_the_line_as_it_is_now()
 {
    let harness = Harness::<App>::new();
    let mut runtime = on_finding(&harness);
    press(&mut runtime, "finding-go-0", 200.0);
    harness.fake.answer(
        "changeDiff",
        Ok(json!({"_tag": "Unavailable",
            "reason": "GitLab keeps no version of gitlab.example.com/mk/project!7 at 0f0e0d0"})),
    );
    settle(&mut runtime, &harness, 300.0);
    assert!(said(&runtime, "GitLab keeps no version"));
    let place = label_of(&runtime, "finding-recorded");
    assert!(
        place.contains(&format!(
            "Recorded at {OLD}: src/ledger.rs, old side, line 2"
        )),
        "{place}"
    );
    assert!(said(&runtime, "refund(id)"));
    assert!(
        !read_now(&harness),
        "the file as it is now is never read in its place"
    );
    assert!(runtime.state.record.open.as_ref().unwrap().source.is_none());
}

fn tree_nodes(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(tree_nodes(child));
    }
    found
}

fn a11y_keyed(runtime: &Runtime<App>, key: &str) -> Value {
    let tree = runtime.accessibility_json();
    tree_nodes(&tree)
        .into_iter()
        .find(|node| node["key"] == key)
        .unwrap_or_else(|| panic!("no {key} in {tree:#}"))
        .clone()
}

fn focused(runtime: &Runtime<App>) -> Option<String> {
    let tree = runtime.accessibility_json();
    tree_nodes(&tree)
        .into_iter()
        .find(|node| {
            node["states"]
                .as_array()
                .is_some_and(|states| states.iter().any(|s| s == "focused"))
        })
        .and_then(|node| node["key"].as_str().map(String::from))
}

/// How many live regions a screen reader hears `words` from: a region's own text counts once,
/// however many of its children say it.
fn announced(runtime: &Runtime<App>, words: &str) -> usize {
    fn live(node: &Value) -> bool {
        node["role"] == "status"
            || node["role"] == "alert"
            || node["states"].as_array().is_some_and(|s| {
                s.iter()
                    .any(|s| s.as_str().is_some_and(|s| s.starts_with("live-")))
            })
    }
    fn says(node: &Value, words: &str) -> bool {
        node["name"].as_str().is_some_and(|n| n.contains(words))
            || node["children"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|c| says(c, words))
    }
    fn count(node: &Value, words: &str) -> usize {
        if live(node) {
            return usize::from(says(node, words));
        }
        node["children"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| count(c, words))
            .sum()
    }
    count(&runtime.accessibility_json(), words)
}

fn settled_frames(runtime: &mut Runtime<App>) {
    runtime.settle_all();
    for at in 1..8 {
        runtime.frame(f64::from(at) * 0.1);
    }
}

#[test]
fn before_sending_each_send_control_says_where_the_words_go_and_to_whom() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness.fake.answer(
        "changeThreads",
        Ok(threads(
            true,
            vec![on_line(
                "t1",
                HEAD,
                "old",
                2,
                2,
                vec![note("ana", "Why drop old?")],
            )],
        )),
    );
    settle(&mut runtime, &harness, 300.0);
    writing(&mut runtime, To::Thread, Side::Old, 2, "Keep this line");
    runtime.frame_at(350.0);
    let send = a11y_keyed(&runtime, "add-comment");
    assert_eq!(send["name"], "Post thread");
    assert_eq!(
        send["description"],
        "It is posted as a thread on !7 as your forge login."
    );
    runtime.update(|app, _| app.comment_to(To::Private));
    runtime.frame_at(380.0);
    assert_eq!(
        a11y_keyed(&runtime, "add-comment")["description"],
        "It is kept as a private draft for the agent you send your review to."
    );
    runtime.update(|app, _| app.close_diff_comment());
    press(&mut runtime, "reply-t1", 400.0);
    runtime.update(|app, _| {
        app.diff.as_mut().unwrap().replying.as_mut().unwrap().1.text = "It was dead code.".into()
    });
    runtime.frame_at(480.0);
    let reply = a11y_keyed(&runtime, "send-reply-t1");
    assert_eq!(reply["name"], "Reply");
    assert_eq!(
        reply["description"],
        "It is posted on ana's thread on !7 as your forge login."
    );
}

#[test]
fn a_resolve_or_reply_result_is_announced_once_and_focus_returns_to_its_thread() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness.fake.answer(
        "changeThreads",
        Ok(threads(
            true,
            vec![on_line(
                "t1",
                HEAD,
                "old",
                2,
                2,
                vec![note("ana", "Why drop old?")],
            )],
        )),
    );
    settle(&mut runtime, &harness, 300.0);
    press(&mut runtime, "resolve-t1", 400.0);
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "WriteRefused", "reason": "GitLab refused it: 403", "transient": false})),
    );
    settle(&mut runtime, &harness, 500.0);
    settled_frames(&mut runtime);
    assert_eq!(
        announced(&runtime, "Not resolved: GitLab refused it: 403"),
        1
    );
    assert_eq!(focused(&runtime).as_deref(), Some("thread-t1"));

    press(&mut runtime, "reply-t1", 600.0);
    runtime.update(|app, _| {
        app.diff.as_mut().unwrap().replying.as_mut().unwrap().1.text = "It was dead code.".into()
    });
    press(&mut runtime, "send-reply-t1", 700.0);
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "WriteUnknown", "reason": "GitLab did not answer"})),
    );
    settle(&mut runtime, &harness, 800.0);
    settled_frames(&mut runtime);
    assert_eq!(announced(&runtime, "May have landed"), 1);
    assert_eq!(focused(&runtime).as_deref(), Some("thread-t1"));

    press(&mut runtime, "resolve-t1", 900.0);
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "Written", "thread": "t1", "reconciled": true})),
    );
    settle(&mut runtime, &harness, 1000.0);
    let mut resolved = on_line("t1", HEAD, "old", 2, 2, vec![note("ana", "Why drop old?")]);
    resolved["resolved"] = json!(true);
    harness
        .fake
        .answer("changeThreads", Ok(threads(true, vec![resolved])));
    settle(&mut runtime, &harness, 1100.0);
    settled_frames(&mut runtime);
    assert!(runtime.find("resolve-t1").is_none());
    assert_eq!(announced(&runtime, "Resolved ana's thread."), 1);
    assert_eq!(focused(&runtime).as_deref(), Some("thread-t1"));
}

#[test]
fn a_new_thread_hands_focus_to_itself_once_written_and_to_its_retry_when_not() {
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness
        .fake
        .answer("changeThreads", Ok(threads(true, vec![])));
    settle(&mut runtime, &harness, 300.0);
    writing(&mut runtime, To::Thread, Side::Old, 2, "Keep this line");
    press(&mut runtime, "add-comment", 400.0);
    let key = harness.fake.asked_of("changeThreadWrite")[0]["write"]["key"]
        .as_str()
        .unwrap()
        .to_string();
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "WriteRefused", "reason": "GitLab refused it: 403", "transient": false})),
    );
    settle(&mut runtime, &harness, 500.0);
    settled_frames(&mut runtime);
    assert_eq!(announced(&runtime, "Not posted: GitLab refused it: 403"), 1);
    assert_eq!(focused(&runtime), Some(format!("post-{key}")));
    press(&mut runtime, &format!("post-again-{key}"), 600.0);
    harness.fake.answer(
        "changeThreadWrite",
        Ok(json!({"_tag": "Written", "thread": "t9", "reconciled": true})),
    );
    settle(&mut runtime, &harness, 700.0);
    harness.fake.answer(
        "changeThreads",
        Ok(threads(
            true,
            vec![on_line(
                "t9",
                HEAD,
                "old",
                2,
                2,
                vec![note("mk", "Keep this line")],
            )],
        )),
    );
    settle(&mut runtime, &harness, 800.0);
    settled_frames(&mut runtime);
    assert_eq!(focused(&runtime).as_deref(), Some("thread-t9"));
}

#[test]
fn a_release_that_fails_is_announced_once_and_focus_returns_to_the_change() {
    let harness = Harness::<App>::new();
    let mut runtime = change_shown(&harness);
    press(&mut runtime, "diff-ship-release", 400.0);
    harness.fake.answer("offers", Ok(ship_offers()));
    settle(&mut runtime, &harness, 500.0);
    press(&mut runtime, "offer-start", 600.0);
    harness.fake.answer(
        "act",
        Err(collie_desktop_board::calls::CallError(
            "Collie on mk-pc is busy".into(),
        )),
    );
    settle(&mut runtime, &harness, 700.0);
    settled_frames(&mut runtime);
    assert_eq!(announced(&runtime, "Collie on mk-pc is busy"), 1);
    assert_eq!(focused(&runtime).as_deref(), Some("diff-ship-release"));
}

#[test]
fn a_source_runs_plan_draft_and_a_changes_draft_go_as_one_private_delivery_kept_until_applied() {
    use collie_desktop_board::record::review::plan_anchor;
    let harness = Harness::<App>::new();
    let mut runtime = change_open(&harness);
    harness
        .fake
        .answer("changeThreads", Ok(threads(true, vec![])));
    settle(&mut runtime, &harness, 300.0);
    runtime.update(|app, _| app.record.open.as_mut().unwrap().task = Some("b1".into()));
    builder_live(&mut runtime);
    comment(&mut runtime, "This should be the 404 the ticket asks for.");

    runtime.update(|app, _| app.open_in_task("r2".into(), "plan"));
    runtime.update(|app, _| {
        app.choose_plan_span(plan_anchor(
            "issues/03-api.md",
            "Return 404 for a missing post",
            None,
        ));
        app.record.open.as_mut().unwrap().comment.text = "Is this still the contract?".into();
        app.add_plan_comment();
    });
    runtime.update(|app, tx| app.go_back(tx));
    harness
        .fake
        .push("runDetail", Ok(detail(HEAD, &["src/a.rs"])));
    settle(&mut runtime, &harness, 400.0);
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, "r1");
    assert!(said(&runtime, "On issues/03-api.md, in the plan of Run r2"));
    assert!(label_of(&runtime, "send-review").contains("Send 2 comments"));
    assert_eq!(
        label_of(&runtime, "review-goes"),
        "They go privately, as one message, to implementer on Run r1."
    );

    let kept_by = |runtime: &Runtime<App>, run: &str| {
        runtime
            .state
            .record
            .drafts
            .get(&("inst-build".to_string(), run.to_string()))
            .map_or(0, Vec::len)
    };
    assert_eq!(
        (kept_by(&runtime, "r1"), kept_by(&runtime, "r2")),
        (1, 1),
        "each Run keeps the draft it made"
    );

    press(&mut runtime, "send-review", 500.0);
    let sent = harness.fake.asked_of("act")[0]["action"].clone();
    assert_eq!(sent["_tag"], "Deliver");
    assert_eq!(sent["runId"], "r1");
    assert!(
        sent.get("plan").is_none(),
        "another Run's plan is not r1's: {sent}"
    );
    let text = sent["text"].as_str().unwrap();
    assert!(
        text.contains("`issues/03-api.md` in the plan of Run r2")
            && text.contains(&format!("`src/a.rs:2` in {URL} at {HEAD}"))
            && text.contains("Is this still the contract?")
            && text.contains("This should be the 404 the ticket asks for.")
            && !text.contains("Revise the plan"),
        "{text}"
    );
    harness.fake.answer(
        "act",
        Err(collie_desktop_board::calls::CallError(
            "The agent has ended; pick another.".into(),
        )),
    );
    settle(&mut runtime, &harness, 600.0);
    assert!(
        label_of(&runtime, "send-review").contains("Send 2 comments"),
        "a delivery that failed keeps both drafts"
    );
    press(&mut runtime, "notice-again", 700.0);
    harness.fake.answer("act", Ok(json!("Delivered")));
    settle(&mut runtime, &harness, 800.0);
    assert!(runtime.find("send-review").is_none(), "applied, both go");
    assert_eq!(
        (kept_by(&runtime, "r1"), kept_by(&runtime, "r2")),
        (0, 0),
        "applied, both Runs' drafts go"
    );
}

/// Gives the open record's Task the merge requests `labels` name.
/// The builder live on Run r1's cards on Build box, to take review comments.
fn builder_live(runtime: &mut Runtime<App>) {
    runtime.update(|app, _| {
        for card in app
            .machines
            .iter_mut()
            .filter(|m| m.machine.installation == "inst-build")
            .flat_map(|m| m.cards.iter_mut())
            .filter(|card| card.run == "r1")
        {
            card.agents = serde_json::from_value(json!([{"name": "build-1", "role": "implementer",
                "status": "working", "now": null, "run": "r1"}]))
            .unwrap();
        }
    });
}

fn task_with_mrs(runtime: &mut Runtime<App>, labels: &'static [&'static str]) {
    runtime.update(move |app, _| {
        let installation = app.record.open.as_ref().unwrap().installation.clone();
        let card = app
            .machines
            .iter_mut()
            .filter(|m| m.machine.installation == installation)
            .flat_map(|m| m.cards.iter_mut())
            .next()
            .expect("a Task on the record's machine");
        card.mrs = Some(
            labels
                .iter()
                .map(|label| {
                    serde_json::from_value(json!({
                        "id": label, "mr": label, "label": label, "short": label, "url": null,
                        "run": "r1", "state": "open", "checks": null, "head": null, "ready": false,
                        "disposition": null, "waitsOn": []
                    }))
                    .unwrap()
                })
                .collect(),
        );
        let task = card.id.clone();
        app.record.open.as_mut().unwrap().task = Some(task);
    });
}

#[test]
fn a_changes_draft_says_which_merge_request_only_where_the_task_has_several() {
    for (labels, on) in [(&["!7", "!8"][..], true), (&["!7"][..], false)] {
        let harness = Harness::<App>::new();
        let mut runtime = change_open(&harness);
        harness
            .fake
            .answer("changeThreads", Ok(threads(true, vec![])));
        settle(&mut runtime, &harness, 300.0);
        task_with_mrs(&mut runtime, labels);
        builder_live(&mut runtime);
        comment(&mut runtime, "Name this better.");
        runtime.frame_at(450.0);
        assert_eq!(said(&runtime, ", on !7"), on, "the tray, with {labels:?}");
        // The Task's gate stacks above the diff here, so the tray is scrolled to.
        runtime.update(|_, tx| tx.scroll_to_instant("review-scroll", 0.0, 10_000.0));
        press(&mut runtime, "send-review", 500.0);
        let sent = harness.fake.asked_of("act");
        let text = sent[0]["action"]["text"].as_str().unwrap();
        assert_eq!(
            text.contains(&format!("`src/a.rs:2` on !7 in {URL}")),
            on,
            "{text}"
        );
        assert_eq!(text.contains("on !"), on, "{text}");
    }
}

#[test]
fn finding_choices_survive_refresh_and_only_checked_open_ids_reach_the_source_machine() {
    let harness = Harness::<App>::new();
    let mut runtime = on_finding(&harness);
    assert!(runtime.find("finding-check-0").is_none());
    assert!(runtime.find("finding-dismiss-0").is_none());
    let mut read = detail(HEAD, &[]);
    read["detail"]["findings"] = json!([
        {"id":"a","status":"open","title":"Retry","severity":"major"},
        {"id":"b","status":"disputed","title":"Cache","severity":"minor","suggested":"fix"},
        {"id":"c","status":"open","title":"Expiry","severity":"minor"}
    ]);
    harness.fake.push("runDetail", Ok(read.clone()));
    harness.fake.answer("offers",Ok(json!([{"id":"choose","title":"Implement selected","workflow":"build","selects":"many","kind":"action","primary":true}])));
    settle(&mut runtime, &harness, 200.0);
    for width in [1700.0, 1050.0] {
        runtime.set_viewport((width, 1400.0), 1.0);
        runtime.settle_all();
        runtime.frame(0.0);
        let x = |key: &str| {
            runtime
                .elements()
                .into_iter()
                .find(|e| !e.exiting && e.key.as_deref() == Some(key))
                .unwrap_or_else(|| panic!("no {key}"))
                .rect[0]
        };
        for key in [
            "findings",
            "finding-0",
            "finding-title-0",
            "finding-status-0",
            "finding-take-choose",
        ] {
            assert!(
                (x("review") - x(key)).abs() < 1.0,
                "{key} not aligned at {width}"
            );
        }
    }
    press(&mut runtime, "finding-check-0", 300.0);
    press(&mut runtime, "finding-check-2", 400.0);
    read["detail"]["findings"][1]["status"] = json!("taken");
    read["detail"]["revision"]["seq"] = json!(8.0);
    harness.fake.push("runDetail", Ok(read));
    settle(&mut runtime, &harness, 500.0);
    assert!(runtime.find("finding-check-1").is_none());
    press(&mut runtime, "finding-take-choose", 600.0);
    let sent = harness.fake.asked_of("act");
    let last = sent.last().unwrap();
    assert_eq!(last["installation"], "inst-build");
    assert_eq!(
        last["action"],
        json!({"_tag":"Invoke","runId":"r1","offer":"choose","input":{"findings":["c"]}})
    );
}

#[test]
fn one_finding_offer_sends_row_id_independent_of_checkboxes_and_hides_when_settled() {
    let harness = Harness::<App>::new();
    let mut runtime = on_finding(&harness);
    let mut read = detail(HEAD, &[]);
    read["detail"]["findings"] = json!([
        {"id":"a","status":"open","title":"Retry","severity":"major"},
        {"id":"b","status":"disputed","title":"Cache","severity":"minor","suggested":"fix"},
        {"id":"c","status":"open","title":"Expiry","severity":"minor"}
    ]);
    harness.fake.push("runDetail", Ok(read.clone()));
    harness.fake.answer(
        "offers",
        Ok(json!([
            {"id":"choose","title":"Implement selected","workflow":"implement","selects":"many","kind":"action","primary":true},
            {"id":"investigate-further","title":"Investigate further","workflow":"investigate","selects":"one","kind":"action","primary":false},
            {"id":"plan-this","title":"Plan this","workflow":"plan","selects":"one","kind":"action","primary":false,"unavailable":"Needs plan sign-in"}
        ])),
    );
    settle(&mut runtime, &harness, 200.0);
    for width in [1700.0, 1050.0] {
        runtime.set_viewport((width, 1400.0), 1.0);
        runtime.settle_all();
        runtime.frame(0.0);
        let x = |key: &str| {
            runtime
                .elements()
                .into_iter()
                .find(|e| !e.exiting && e.key.as_deref() == Some(key))
                .unwrap_or_else(|| panic!("no {key}"))
                .rect[0]
        };
        assert!(
            (x("review") - x("finding-one-row-0")).abs() < 1.0,
            "one-offer row not left-aligned at {width}"
        );
    }
    assert!(said(&runtime, "Needs plan sign-in"));
    let before = harness.fake.asked_of("act").len();
    press(&mut runtime, "finding-one-plan-this-2", 250.0);
    assert_eq!(harness.fake.asked_of("act").len(), before);

    press(&mut runtime, "finding-one-investigate-further-2", 300.0);
    let sent = harness.fake.asked_of("act");
    let last = sent.last().unwrap();
    assert_eq!(last["installation"], "inst-build");
    assert_eq!(
        last["action"],
        json!({"_tag":"Invoke","runId":"r1","offer":"investigate-further","input":{"findings":["c"]}})
    );

    read["detail"]["findings"][2]["status"] = json!("taken");
    read["detail"]["revision"]["seq"] = json!(9.0);
    harness.fake.push("runDetail", Ok(read));
    settle(&mut runtime, &harness, 400.0);
    assert!(runtime.find("finding-one-investigate-further-2").is_none());
    assert!(runtime.find("finding-one-plan-this-2").is_none());
}
