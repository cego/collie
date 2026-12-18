//! Streams a deterministic multi-file Run diff into the Diff tab one file part at a time,
//! drawing each arrival, and prints the time and count of any mismatch from ground truth.

use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::{App, view};
use collie_desktop_terminal::view::Tab;
use rune::{Env, Runtime};
use rune_kit::diff::{LineRange, LineRef, Side};
use serde_json::{Value, json};
use std::time::Instant;

const FLOCK: &str = include_str!("../../fixtures/flock.ndjson");
const FILES: usize = 120;
const LINES_PER_FILE: usize = 120;
const HUNK_OLD: usize = 100;
const HUNK_NEW: usize = 100;

fn patch_for(index: usize) -> (String, String) {
    let path = format!("src/core/mod{:02}/file_{index:03}.rs", index / 12);
    let mut patch = format!(
        "diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1,{HUNK_OLD} +1,{HUNK_NEW} @@\n"
    );
    for line in 0..LINES_PER_FILE {
        let text = format!(
            "let value_{line} = compute_{index}_{line}(context, argument_{line}, state); // realistic source line"
        );
        if (40..60).contains(&line) {
            patch.push('-');
        } else if (60..80).contains(&line) {
            patch.push('+');
        } else {
            patch.push(' ');
        }
        patch.push_str(&text);
        patch.push('\n');
    }
    (path, patch)
}

fn detail() -> Value {
    let files: Vec<Value> = (0..FILES)
        .map(|index| {
            let (path, _) = patch_for(index);
            json!({"path": path, "status": "modified", "added": 20, "removed": 20})
        })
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
        "mr": {"_tag": "Details", "iid": "7", "project": "gitlab.example.com/mk/project",
            "title": "Cards", "state": "opened", "author": "mk", "assignees": [],
            "sourceBranch": "cards", "targetBranch": "main", "pipeline": "passed",
            "approvals": "0 of 1", "unresolved": false, "notes": 0.0, "headSha": "",
            "mergedSha": "", "updatedAt": 0.0, "url": "https://gitlab.example.com/mk/project/-/merge_requests/7"},
        "agents": [{"operation": "build", "agent": "build-1", "harness": "claude"}]
    }, "asOf": null, "bytes": 100})
}

fn settle(runtime: &mut Runtime<App>, harness: &Harness<App>) {
    harness.settle(&mut runtime.state);
    runtime.update(|_, _| {});
    runtime.frame(0.016);
}

fn main() {
    let harness = Harness::<App>::new();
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
    runtime.update(|app, _| {
        app.open_record(
            "inst-build".into(),
            "r1".into(),
            "Build box".into(),
            Some("diff"),
        )
    });
    harness.fake.push("runDetail", Ok(detail()));
    settle(&mut runtime, &harness);

    let started = Instant::now();
    let mut answered = 0;
    while answered < FILES {
        let asked = harness.fake.asked_of("runFile");
        let Some(request) = asked.get(answered) else {
            break;
        };
        let item = request["ref"].as_str().unwrap_or_default();
        let index = item
            .strip_prefix("diff:src/core/mod")
            .and_then(|rest| rest.split_once("/file_"))
            .and_then(|(_, rest)| rest.strip_suffix(".rs"))
            .and_then(|number| number.parse::<usize>().ok());
        let Some(index) = index else {
            break;
        };
        let (_, patch) = patch_for(index);
        harness.fake.answer(
            "runFile",
            Ok(json!({
                "ref": item,
                "encoding": "utf8",
                "content": patch,
                "size": patch.len()
            })),
        );
        settle(&mut runtime, &harness);
        if answered == 10 {
            runtime.update(|app, _| {
                if let Some(tab) = app.diff.as_mut() {
                    let file = tab.state.file_index("src/core/mod00/file_000.rs");
                    if let Some(file) = file {
                        let line = LineRef::new(Side::New, 2);
                        tab.state.set_selection(Some(LineRange {
                            file,
                            start: line,
                            end: line,
                        }));
                    }
                }
            });
            settle(&mut runtime, &harness);
        }
        answered += 1;
    }
    let elapsed = started.elapsed().as_secs_f64() * 1000.0;

    let mut mismatches = 0u64;
    let Some(tab) = runtime.state.diff.as_ref() else {
        println!("{}", json!({"stream_ms": elapsed, "mismatches": 1}));
        return;
    };
    if answered != FILES || tab.state.files().len() != FILES {
        mismatches += 1;
    }
    let total_lines: usize = tab.state.files().iter().map(|f| f.hunks.iter().map(|h| h.lines.len()).sum::<usize>()).sum();
    if total_lines != FILES * LINES_PER_FILE {
        mismatches += 1;
    }
    for index in 0..FILES {
        let (path, _) = patch_for(index);
        let Some(file) = tab.state.files().iter().find(|f| f.path() == path) else {
            mismatches += 1;
            continue;
        };
        let lines: usize = file.hunks.iter().map(|h| h.lines.len()).sum();
        if lines != LINES_PER_FILE || file.hunks.len() != 1 {
            mismatches += 1;
        }
    }
    let selected = tab.state.selection().and_then(|range| {
        let file = tab.state.files().get(range.file)?;
        Some((file.path().to_string(), range.start.side, range.start.line))
    });
    if selected
        != Some((
            "src/core/mod00/file_000.rs".to_string(),
            Side::New,
            2,
        ))
    {
        mismatches += 1;
    }
    let tree_files = runtime
        .elements()
        .into_iter()
        .filter(|e| {
            !e.exiting
                && e.key
                    .as_deref()
                    .is_some_and(|key| key.starts_with("tree-file-"))
        })
        .count();
    if tree_files != FILES {
        mismatches += 1;
    }

    println!("{}", json!({"stream_ms": elapsed, "mismatches": mismatches}));
}
