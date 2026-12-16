//! `desktop/src/shared/test/review-comments.test.ts`, with each diff anchor taken from a rune-kit Diff's
//! selection.

use collie_desktop_board::record::review::{
    Anchor, Change, Draft, Kind, add_draft, clear_sent, compose, diff_anchor, edit_draft, in_hunks,
    lines_at, plan_anchor, remove_draft, send_back_note, unticked,
};
use collie_desktop_protocol::generated::CriteriaItem;
use rune_kit::diff::{DiffState, LineRange, LineRef, Side, parse};

fn plan(id: &str, file: &str, quote: &str, text: &str) -> Draft {
    Draft {
        id: id.into(),
        anchor: Anchor::Plan {
            file: file.into(),
            quote: quote.into(),
            run: None,
        },
        kind: Kind::Comment,
        text: text.into(),
    }
}

const HEAD: &str = "2 review comments from the human in Desktop. Each names where it is, quotes what it is about, then says what they want.";
const REVISE: &str = "Revise the plan and tickets where these comments call for changes. Preserve the Run's scope and constraints. Leave its next-choice menu unanswered.";

#[test]
fn a_selection_that_is_empty_or_only_whitespace_is_no_anchor() {
    assert_eq!(plan_anchor("SPEC.md", "", None), None);
    assert_eq!(plan_anchor("SPEC.md", " \n\t ", None), None);
    assert_eq!(
        plan_anchor("issues/01-a.md", "  the words  ", None),
        Some(Anchor::Plan {
            file: "issues/01-a.md".into(),
            quote: "  the words  ".into(),
            run: None,
        })
    );
}

#[test]
fn drafts_are_added_in_order_edited_and_removed_by_id() {
    let one = plan("a", "SPEC.md", "x", "first");
    let two = plan("b", "SPEC.md", "y", "second");
    let drafts = add_draft(&add_draft(&[], one), two.clone());
    let ids: Vec<&str> = drafts.iter().map(|d| d.id.as_str()).collect();
    assert_eq!(ids, ["a", "b"]);
    assert_eq!(edit_draft(&drafts, "b", "sharper")[1].text, "sharper");
    assert_eq!(remove_draft(&drafts, "a"), [two]);
}

#[test]
fn a_send_clears_only_the_drafts_it_carried_as_they_were_sent() {
    let drafts = [
        plan("a", "SPEC.md", "x", "1"),
        plan("b", "SPEC.md", "y", "2"),
    ];
    let meanwhile = plan("c", "SPEC.md", "z", "3");
    let edited = edit_draft(&drafts, "b", "2, sharper");
    let all = [edited.clone(), vec![meanwhile.clone()]].concat();
    assert_eq!(clear_sent(&all, &drafts), [edited[1].clone(), meanwhile]);
}

#[test]
fn the_message_numbers_each_comment_in_the_order_written_with_its_place_quote_and_words() {
    let words = "Drop this.\n\n  Keep *that*, exactly as I typed it  ";
    assert_eq!(
        compose(
            &[
                plan(
                    "a",
                    "SPEC.md",
                    "The tab reads\nthe files again",
                    "Is this true?"
                ),
                plan("b", "issues/02-plan.md", "stamp", words),
            ],
            false
        ),
        [
            HEAD,
            "",
            "1. the plan's `SPEC.md`",
            "> The tab reads",
            "> the files again",
            "",
            "Is this true?",
            "",
            "2. the plan's `issues/02-plan.md`",
            "> stamp",
            "",
            words,
            "",
            REVISE,
        ]
        .join("\n")
    );
}

#[test]
fn a_plan_revision_instruction_preserves_exact_comments_and_does_not_select_an_implementation_choice()
 {
    let words = "  Start with DEV only.\nDo not lose this whitespace.  ";
    let message = compose(&[plan("p", "SPEC.md", "STAGE", words)], false);
    assert!(message.contains(words));
    assert!(message.contains("Revise the plan and tickets"));
    assert!(message.contains("Leave its next-choice menu unanswered."));
}

#[test]
fn a_source_runs_ticket_and_a_changes_lines_go_as_one_message_naming_each_and_only_the_recipients_own_plan_is_to_be_revised()
 {
    let ticket = Draft {
        id: "t".into(),
        anchor: plan_anchor(
            "issues/03-api.md",
            "Return 404 for a missing post",
            Some("run-plan-1"),
        )
        .unwrap(),
        kind: Kind::Comment,
        text: "Is this still the contract?".into(),
    };
    let line = Draft {
        id: "d".into(),
        anchor: Anchor::Diff {
            path: "src/api.ts".into(),
            side: Side::Old,
            first: 12,
            last: 13,
            lines: vec!["if (!post)".into(), "  return 500".into()],
            of: Some(Change {
                mr: "https://gitlab.example.com/group/api/-/merge_requests/42".into(),
                label: "!42".into(),
                head: "abc1234".into(),
            }),
        },
        kind: Kind::Comment,
        text: "  This should be the 404 the ticket asks for.  ".into(),
    };
    assert_eq!(
        compose(&[ticket, line], false),
        [
            HEAD,
            "",
            "1. `issues/03-api.md` in the plan of Run run-plan-1",
            "> Return 404 for a missing post",
            "",
            "Is this still the contract?",
            "",
            "2. `src/api.ts:12-13` (as it was) in https://gitlab.example.com/group/api/-/merge_requests/42 at abc1234",
            "> if (!post)",
            ">   return 500",
            "",
            "  This should be the 404 the ticket asks for.  ",
        ]
        .join("\n")
    );
}

#[test]
fn one_comment_is_said_as_one() {
    assert_eq!(
        compose(&[plan("a", "SPEC.md", "q", "c")], false)
            .lines()
            .next(),
        Some(
            "1 review comment from the human in Desktop. Each names where it is, quotes what it is about, then says what they want."
        )
    );
}

#[test]
fn a_long_quote_keeps_its_start_and_end_300_characters_in_all() {
    let quote = format!("{}{}", "a".repeat(200), "b".repeat(200));
    let said = compose(&[plan("a", "SPEC.md", &quote, "c")], false);
    assert_eq!(
        said.lines().nth(3),
        Some(format!("> {}…{}", "a".repeat(150), "b".repeat(149)).as_str())
    );
    let short = "c".repeat(300);
    let said = compose(&[plan("a", "SPEC.md", &short, "c")], false);
    assert_eq!(said.lines().nth(3), Some(format!("> {short}").as_str()));
}

const CHANGED: &str = "diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,4 @@
 one
-two
+TWO
 three
 four
@@ -20,3 +20,5 @@ fn
 twenty
+inserted
+again
 twentyone
 twentytwo
";

const DELETED: &str = "diff --git a/old.txt b/old.txt
deleted file mode 100644
index 1111111..0000000
--- a/old.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-gone
-also gone
";

/// The anchor of a rune-kit Diff of `CHANGED` with `start..end` selected.
fn selected(start: (Side, u32), end: (Side, u32)) -> Anchor {
    let mut diff = DiffState::new(parse(CHANGED));
    diff.set_selection(Some(LineRange {
        file: 0,
        start: LineRef::new(start.0, start.1),
        end: LineRef::new(end.0, end.1),
    }));
    diff_anchor(&diff).expect("a selection")
}

fn on(side: Side, first: u32, last: u32, lines: &[&str]) -> Anchor {
    Anchor::Diff {
        path: "src/a.ts".into(),
        side,
        first,
        last,
        lines: lines.iter().map(|l| l.to_string()).collect(),
        of: None,
    }
}

#[test]
fn a_diff_anchor_quotes_a_line_range_on_either_side() {
    use Side::{New, Old};
    assert_eq!(
        selected((New, 21), (New, 21)),
        on(New, 21, 21, &["inserted"])
    );
    assert_eq!(
        selected((New, 22), (New, 20)),
        on(New, 20, 22, &["twenty", "inserted", "again"])
    );
    assert_eq!(selected((Old, 2), (Old, 2)), on(Old, 2, 2, &["two"]));
    assert_eq!(
        selected((Old, 1), (Old, 3)),
        on(Old, 1, 3, &["one", "two", "three"])
    );
}

#[test]
fn a_range_from_one_side_to_the_other_is_only_its_first_line_so_no_line_is_misquoted() {
    assert_eq!(
        selected((Side::Old, 2), (Side::New, 3)),
        on(Side::Old, 2, 2, &["two"])
    );
}

#[test]
fn nothing_selected_is_no_anchor() {
    assert_eq!(diff_anchor(&DiffState::new(parse(CHANGED))), None);
}

#[test]
fn a_line_is_in_the_hunks_only_where_the_patch_shows_it_on_the_side_asked() {
    let changed = &parse(CHANGED)[0];
    let deleted = &parse(DELETED)[0];
    assert!(in_hunks(changed, 2, Side::New));
    assert!(in_hunks(changed, 24, Side::New));
    assert!(!in_hunks(changed, 10, Side::New));
    assert!(!in_hunks(changed, 25, Side::New));
    assert!(in_hunks(changed, 22, Side::Old));
    assert!(!in_hunks(changed, 23, Side::Old));
    assert!(in_hunks(deleted, 2, Side::Old));
    assert!(!in_hunks(deleted, 1, Side::New));
}

#[test]
fn a_diff_draft_is_located_by_its_path_and_lines_and_by_the_side_as_it_was_for_removed_ones() {
    use Side::{New, Old};
    let diff = |id: &str, start: (Side, u32), end: (Side, u32)| Draft {
        id: id.into(),
        anchor: selected(start, end),
        kind: Kind::Comment,
        text: id.into(),
    };
    let said = compose(
        &[
            diff("one", (New, 21), (New, 21)),
            diff("many", (New, 20), (New, 22)),
            diff("was", (Old, 1), (Old, 2)),
            diff("was-one", (Old, 2), (Old, 2)),
        ],
        false,
    );
    let places: Vec<&str> = said
        .lines()
        .filter(|line| {
            line.split_once(". ")
                .is_some_and(|(n, _)| n.parse::<u32>().is_ok())
        })
        .collect();
    assert_eq!(
        places,
        [
            "1. `src/a.ts:21`",
            "2. `src/a.ts:20-22`",
            "3. `src/a.ts:1-2` (as it was)",
            "4. `src/a.ts:2` (as it was)",
        ]
    );
    assert!(said.contains("> twenty\n> inserted\n> again"));
}

#[test]
fn a_point_on_a_drawn_line_is_that_line_on_each_side_and_in_split_on_its_half() {
    let diff = DiffState::new(parse(CHANGED));
    let at = |path: &str| {
        lines_at(
            &diff,
            &format!("kit-root/record/diff-body/diff/scroll/rows/{path}"),
        )
        .map(|l| (l.file, l.old, l.new))
    };
    assert_eq!(at("df0.c1/code/text"), Some((0, Some(1), Some(1))));
    assert_eq!(at("df0.o2/gutter/no"), Some((0, Some(2), None)));
    assert_eq!(at("df0.n21/gutter/plus"), Some((0, None, Some(21))));
    assert_eq!(
        at("df0.c22/line/code/text"),
        Some((0, Some(22), Some(24))),
        "an unchanged line in a hunk, its row drawn with a note"
    );
    assert_eq!(at("df0.c10/code"), Some((0, Some(10), Some(10))));
    assert_eq!(
        at("df0.c30/code/text"),
        Some((0, Some(30), Some(32))),
        "an unchanged line shown past the hunk that added two"
    );
    assert_eq!(at("df0.o2/new/code/text"), Some((0, None, Some(2))));
    assert_eq!(at("df0.o2/line/old/code"), Some((0, Some(2), None)));
    assert_eq!(
        at("df0.n21/old"),
        None,
        "the empty half beside an added line"
    );
    assert_eq!(at("df0.c4/notes/a.writing/diff-composer"), None);
    assert_eq!(at("df0"), None);
    assert_eq!(at("df0.g1/expand"), None);
}

const FIXTURE: &str = include_str!("../../../fixtures/review-drafts.json");

fn fixture_draft(draft: &serde_json::Value) -> Draft {
    let s = |key: &str| {
        draft["anchor"][key]
            .as_str()
            .unwrap_or_default()
            .to_string()
    };
    let n = |key: &str| draft["anchor"][key].as_u64().unwrap() as u32;
    let anchor = match draft["anchor"]["_tag"].as_str() {
        Some("Plan") => Anchor::Plan {
            file: s("file"),
            quote: s("quote"),
            run: None,
        },
        _ => Anchor::Diff {
            path: s("path"),
            side: match draft["anchor"]["side"].as_str() {
                Some("deletions") => Side::Old,
                _ => Side::New,
            },
            first: n("first"),
            last: n("last"),
            lines: serde_json::from_value(draft["anchor"]["lines"].clone()).unwrap(),
            of: draft["anchor"].get("of").map(|of| Change {
                mr: of["mr"].as_str().unwrap().into(),
                label: of["label"].as_str().unwrap().into(),
                head: of["head"].as_str().unwrap().into(),
            }),
        },
    };
    Draft {
        id: draft["id"].as_str().unwrap().into(),
        anchor,
        kind: match draft["kind"].as_str() {
            Some("replace") => Kind::Replace,
            Some("delete") => Kind::Delete,
            _ => Kind::Comment,
        },
        text: draft["text"].as_str().unwrap().into(),
    }
}

#[test]
fn the_shared_fixtures_drafts_compose_to_exactly_its_text() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(FIXTURE).unwrap();
    assert_eq!(cases.len(), 3);
    for case in cases {
        let drafts: Vec<Draft> = case["drafts"]
            .as_array()
            .unwrap()
            .iter()
            .map(fixture_draft)
            .collect();
        let composed: Vec<String> = serde_json::from_value(case["composed"].clone()).unwrap();
        assert_eq!(
            compose(&drafts, case["many"].as_bool().unwrap()),
            composed.join("\n"),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn only_a_humans_tick_takes_a_criterion_off_send_backs_note() {
    let item = |criterion: &str, tick: serde_json::Value| -> CriteriaItem {
        let mut item = serde_json::json!({"ticket": "01", "criterion": criterion});
        if !tick.is_null() {
            item["tick"] = tick;
        }
        serde_json::from_value(item).unwrap()
    };
    let by = |origin: &str, ticked: bool| serde_json::json!({"ticked": ticked, "by": {"name": "x", "origin": origin}, "at": "2026-12-01T10:00:00Z"});
    let open = unticked(&[
        item("Nobody looked", serde_json::Value::Null),
        item("The human ticked it", by("desktop", true)),
        item("An agent says met", by("agent", true)),
        item("The human unticked it", by("desktop", false)),
    ]);
    assert_eq!(
        open,
        [
            "Nobody looked",
            "An agent says met",
            "The human unticked it"
        ]
    );
    let replace = Draft {
        kind: Kind::Replace,
        ..plan("r", "SPEC.md", "q", "Build it\n  once")
    };
    assert_eq!(
        send_back_note(&[], &[replace], &open[..1], false),
        [
            "the plan's `SPEC.md`: replace it with “Build it once”",
            "",
            "These acceptance criteria are not ticked yet. Prove them, or say which need me to look:",
            "- Nobody looked",
        ]
        .join("\n")
    );
}
