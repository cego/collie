//! A Run's review comment drafts, what each is about, and the one message they are sent as
//! (ADR-0051): `review-comments.ts`, with diff anchors taken from rune-kit's Diff selection.

use collie_desktop_protocol::generated::{
    Artefact, CriteriaItem, Expect, TaskRun, Verification, VerificationResult,
};
use rune_kit::diff::{DiffState, FileDiff, Line, LineKind, Side};

#[derive(Debug, Clone, PartialEq)]
pub enum Anchor {
    /// A span of a plan file, by its path in the plan directory, quoted as selected.
    Plan {
        file: String,
        quote: String,
        /// Set only for another Run's plan, such as a source Run's opened from Task Evidence.
        run: Option<String>,
    },
    /// A span of a Task spec file, as the spec reader names it, quoted as selected.
    Spec { file: String, quote: String },
    /// Lines of a changed file on one side: as it is now (`New`) or as it was (`Old`), in the
    /// Run's own patch or, with `of`, in a change at one head.
    Diff {
        path: String,
        side: Side,
        first: u32,
        last: u32,
        lines: Vec<String>,
        of: Option<Change>,
    },
}

/// A merge request at one head, whose diff the Diff tab reads from its forge.
#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    pub mr: String,
    /// How the record names it, as `!7` or `#7`.
    pub label: String,
    /// The head it is read at; empty while asked for the newest.
    pub head: String,
}

impl Change {
    /// Its label and short head, as the tab and the drafts say it.
    pub fn said(&self) -> String {
        match self.head.get(..7) {
            Some(short) => format!("{} at {short}", self.label),
            None => self.label.clone(),
        }
    }
}

/// Where a review finding was recorded: a file's lines on one side of the change its reviewer
/// read, and the words it quoted.
#[derive(Debug, Clone, PartialEq)]
pub struct Recorded {
    pub path: String,
    pub side: Side,
    pub first: u32,
    pub last: u32,
    pub quote: Option<String>,
}

impl Recorded {
    /// The revision, file, side and lines, as the finding names them.
    pub fn said(&self, head: &str) -> String {
        let side = match self.side {
            Side::Old => "old side",
            Side::New => "new side",
        };
        let lines = match self.first == self.last {
            true => format!("line {}", self.first),
            false => format!("lines {}–{}", self.first, self.last),
        };
        format!("Recorded at {head}: {}, {side}, {lines}", self.path)
    }
}

/// What a draft asks for: Desktop never applies a replacement or a deletion itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Kind {
    #[default]
    Comment,
    Replace,
    Delete,
}

impl Kind {
    pub fn said(self) -> &'static str {
        match self {
            Kind::Comment => "Comment",
            Kind::Replace => "Suggested replacement",
            Kind::Delete => "Delete",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Draft {
    pub id: String,
    pub anchor: Anchor,
    pub kind: Kind,
    /// The words of a comment, the replacement, or a deletion's reason, which may be empty.
    pub text: String,
}

pub fn add_draft(drafts: &[Draft], draft: Draft) -> Vec<Draft> {
    [drafts, &[draft]].concat()
}

pub fn edit_draft(drafts: &[Draft], id: &str, text: &str) -> Vec<Draft> {
    drafts
        .iter()
        .map(|draft| match draft.id == id {
            true => Draft {
                text: text.into(),
                ..draft.clone()
            },
            false => draft.clone(),
        })
        .collect()
}

pub fn remove_draft(drafts: &[Draft], id: &str) -> Vec<Draft> {
    drafts.iter().filter(|d| d.id != id).cloned().collect()
}

/// What is left once the drafts `sent` carried have gone; one edited since is kept.
pub fn clear_sent(drafts: &[Draft], sent: &[Draft]) -> Vec<Draft> {
    drafts
        .iter()
        .filter(|d| !sent.iter().any(|s| s.id == d.id && s.text == d.text))
        .cloned()
        .collect()
}

/// A selection in a plan file as an anchor; none for one with nothing but whitespace.
pub fn spec_anchor(file: &str, selected: &str) -> Option<Anchor> {
    (!selected.trim().is_empty()).then(|| Anchor::Spec {
        file: file.into(),
        quote: selected.into(),
    })
}

pub fn plan_anchor(file: &str, selected: &str, run: Option<&str>) -> Option<Anchor> {
    (!selected.trim().is_empty()).then(|| Anchor::Plan {
        file: file.into(),
        quote: selected.into(),
        run: run.map(String::from),
    })
}

fn text_at(file: &FileDiff, line: u32, side: Side) -> Option<&str> {
    file.hunks
        .iter()
        .flat_map(|hunk| &hunk.lines)
        .find(|l| l.number(side) == Some(line))
        .map(|l| l.text.as_str())
}

pub fn in_hunks(file: &FileDiff, line: u32, side: Side) -> bool {
    text_at(file, line, side).is_some()
}

/// The lines selected in `diff` on the side the selection starts on. One crossing to the
/// other side is its first line alone, since the two sides number apart.
pub fn diff_anchor(diff: &DiffState) -> Option<Anchor> {
    let range = diff.selection()?;
    let file = diff.files().get(range.file)?;
    let side = range.start.side;
    let end = match range.end.side == side {
        true => range.end.line,
        false => range.start.line,
    };
    let (first, last) = (range.start.line.min(end), range.start.line.max(end));
    let lines = (first..=last)
        .filter_map(|line| text_at(file, line, side).map(String::from))
        .collect();
    Some(Anchor::Diff {
        path: file.path().into(),
        side,
        first,
        last,
        lines,
        of: None,
    })
}

/// What a point on rune-kit's drawn Diff is over: the file, the row by its key, and that row's
/// line on each side.
#[derive(Debug, Clone, PartialEq)]
pub struct LinesAt {
    pub file: usize,
    pub row: String,
    pub old: Option<u32>,
    pub new: Option<u32>,
}

impl LinesAt {
    pub fn on(&self, side: Side) -> Option<u32> {
        match side {
            Side::Old => self.old,
            Side::New => self.new,
        }
    }
}

/// The lines at the drawn element `path`, by the key rune-kit gives its row: `df{file}.c{old}`
/// for an unchanged line, `.o{old}` for a removed one (in split, one beside the line that
/// replaced it), `.n{new}` for an added one. In split, the half it is in keeps one side.
pub fn lines_at(diff: &DiffState, path: &str) -> Option<LinesAt> {
    let (_, drawn) = path.split_once("/rows/")?;
    let mut parts = drawn.split('/');
    let row = parts.next()?;
    let (file, line) = row.strip_prefix("df")?.split_once('.')?;
    let file: usize = file.parse().ok()?;
    let drawn = diff.files().get(file)?;
    let half = match parts.find(|p| *p != "line") {
        Some("notes") => return None,
        Some("old") => Some(Side::Old),
        Some("new") => Some(Side::New),
        _ => None,
    };
    let n: u32 = line.get(1..)?.parse().ok()?;
    let (old, new) = match &line[..1] {
        "c" => (Some(n), new_of(drawn, n)),
        "o" if half == Some(Side::New) => (None, partner(drawn, n)),
        "o" => (Some(n), None),
        "n" => (None, Some(n)),
        _ => return None,
    };
    let (old, new) = match half {
        Some(Side::Old) => (old, None),
        Some(Side::New) => (None, new),
        None => (old, new),
    };
    (old.is_some() || new.is_some()).then(|| LinesAt {
        file,
        row: row.into(),
        old,
        new,
    })
}

/// One past the last line a hunk covers on a side, from its header's start and count.
fn past(start: u32, count: u32) -> u32 {
    if count == 0 { start + 1 } else { start + count }
}

/// An unchanged line's number as the file is now, from its number as it was.
fn new_of(file: &FileDiff, old: u32) -> Option<u32> {
    let mut shift = 0i64;
    for hunk in &file.hunks {
        if let Some(line) = hunk.lines.iter().find(|l| l.old == Some(old)) {
            return line.new;
        }
        let (old_end, new_end) = (
            past(hunk.old_start, hunk.old_count),
            past(hunk.new_start, hunk.new_count),
        );
        if old_end > old {
            break;
        }
        shift = i64::from(new_end) - i64::from(old_end);
    }
    u32::try_from(i64::from(old) + shift).ok()
}

/// The added line split mode draws beside removed line `old`: the same place in the run of
/// added lines that follows its run of removed ones.
fn partner(file: &FileDiff, old: u32) -> Option<u32> {
    let removed = |l: &Line| l.kind == LineKind::Removed;
    file.hunks.iter().find_map(|hunk| {
        let lines = &hunk.lines;
        let i = lines
            .iter()
            .position(|l| removed(l) && l.old == Some(old))?;
        let first = lines[..i]
            .iter()
            .rposition(|l| !removed(l))
            .map_or(0, |p| p + 1);
        let added = i + lines[i..].iter().take_while(|l| removed(l)).count();
        let at = added + (i - first);
        lines
            .get(added..=at)?
            .iter()
            .all(|l| l.kind == LineKind::Added)
            .then(|| lines[at].new)?
    })
}

const QUOTE_MAX: usize = 300;

/// The quote as `>` lines, a long one kept to its start and end.
fn quoted(quote: &str) -> String {
    let chars: Vec<char> = quote.chars().collect();
    let cut = match chars.len() <= QUOTE_MAX {
        true => quote.to_string(),
        false => {
            let head = (QUOTE_MAX - 1).div_ceil(2);
            let tail = QUOTE_MAX - 1 - head;
            let start: String = chars[..head].iter().collect();
            let end: String = chars[chars.len() - tail..].iter().collect();
            format!("{start}…{end}")
        }
    };
    cut.split('\n')
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn quote_of(anchor: &Anchor) -> String {
    match anchor {
        Anchor::Plan { quote, .. } | Anchor::Spec { quote, .. } => quote.clone(),
        Anchor::Diff { lines, .. } => lines.join("\n"),
    }
}

fn location_of(anchor: &Anchor, many_mrs: bool) -> String {
    match anchor {
        Anchor::Plan {
            file, run: None, ..
        } => format!("the plan's `{file}`"),
        Anchor::Plan {
            file,
            run: Some(run),
            ..
        } => format!("`{file}` in the plan of Run {run}"),
        Anchor::Spec { file, .. } => format!("the Task spec's `{file}`"),
        Anchor::Diff {
            path,
            side,
            first,
            last,
            of,
            ..
        } => {
            let lines = match first == last {
                true => first.to_string(),
                false => format!("{first}-{last}"),
            };
            let was = if *side == Side::Old {
                " (as it was)"
            } else {
                ""
            };
            let change = of
                .as_ref()
                .map(|c| {
                    let on = if many_mrs {
                        format!(" on {}", c.label)
                    } else {
                        String::new()
                    };
                    format!("{on} in {} at {}", c.mr, c.head)
                })
                .unwrap_or_default();
            format!("`{path}:{lines}`{was}{change}")
        }
    }
}

fn counted(drafts: &[Draft]) -> String {
    let s = if drafts.len() == 1 { "" } else { "s" };
    format!("{} review comment{s}", drafts.len())
}

/// What a draft of `kind` keeps of the words typed; none where it would say nothing. A
/// replacement keeps its indentation.
pub fn kept(kind: Kind, typed: &str) -> Option<String> {
    match kind {
        Kind::Comment => Some(typed.trim().to_string()).filter(|said| !said.is_empty()),
        Kind::Replace => (!typed.trim().is_empty()).then(|| typed.trim_end().to_string()),
        Kind::Delete => Some(typed.trim().to_string()),
    }
}

fn wanted(draft: &Draft) -> String {
    match (draft.kind, draft.text.is_empty()) {
        (Kind::Comment, _) => draft.text.clone(),
        (Kind::Replace, _) => format!("Replace it with:\n{}", draft.text),
        (Kind::Delete, true) => "Delete this.".into(),
        (Kind::Delete, false) => format!("Delete this. {}", draft.text),
    }
}

/// The one message the drafts are sent as; a diff draft names its merge request where the
/// Task has more than one.
pub fn compose(drafts: &[Draft], many_mrs: bool) -> String {
    let mut message = vec![format!(
        "{} from the human in Desktop. Each names where it is, quotes what it is about, then says what they want.",
        counted(drafts)
    )];
    message.extend(drafts.iter().enumerate().map(|(at, draft)| {
        format!(
            "{}. {}\n{}\n\n{}",
            at + 1,
            location_of(&draft.anchor, many_mrs),
            quoted(&quote_of(&draft.anchor)),
            wanted(draft)
        )
    }));
    if drafts
        .iter()
        .any(|d| matches!(d.anchor, Anchor::Plan { run: None, .. }))
    {
        message.push("Revise the plan and tickets where these comments call for changes. Preserve the Run's scope and constraints. Leave its next-choice menu unanswered.".into());
    }
    if drafts
        .iter()
        .any(|d| matches!(d.anchor, Anchor::Spec { .. }))
    {
        message.push("Revise the Task spec where these comments call for changes.".into());
    }
    message.join("\n\n")
}

/// The Checks whose newest attempt is not what was expected, by name, in the order first run.
pub fn unproved(checks: &[Verification]) -> Vec<String> {
    let mut names: Vec<&str> = Vec::new();
    for check in checks {
        if !names.contains(&check.name.as_str()) {
            names.push(&check.name);
        }
    }
    names
        .into_iter()
        .filter(|name| {
            let newest = checks
                .iter()
                .filter(|c| c.name == *name)
                .max_by(|a, b| a.at.cmp(&b.at));
            !newest.is_some_and(|c| {
                matches!(
                    (&c.result, &c.expect),
                    (VerificationResult::Pass, Expect::Pass)
                        | (VerificationResult::Fail, Expect::Fail)
                )
            })
        })
        .map(String::from)
        .collect()
}

/// Front doors a human acts through (`isHuman` in `src/proposals.ts`).
const HUMAN_DOORS: [&str; 3] = ["cli-tty", "board", "desktop"];

/// Whether a human's newest tick says the criterion is met.
pub fn human_ticked(criterion: &CriteriaItem) -> bool {
    criterion
        .tick
        .as_ref()
        .is_some_and(|t| t.ticked && HUMAN_DOORS.contains(&t.by.origin.as_str()))
}

/// The criteria no human has ticked: an agent's tick is its say, not the human's.
pub fn unticked(criteria: &[CriteriaItem]) -> Vec<String> {
    criteria
        .iter()
        .filter(|c| !human_ticked(c))
        .map(|c| c.criterion.clone())
        .collect()
}

/// Who last ticked or unticked a criterion, and when: an agent's tick is its say.
pub fn tick_said(criterion: &CriteriaItem, when: impl Fn(&str) -> String) -> Option<String> {
    let tick = criterion.tick.as_ref()?;
    let at = when(&tick.at);
    let human = HUMAN_DOORS.contains(&tick.by.origin.as_str());
    Some(match (human, tick.ticked) {
        (true, true) => format!("Ticked by {} · {at}", tick.by.name),
        (true, false) => format!("Unticked by {} · {at}", tick.by.name),
        (false, true) => format!("{} says met · {at}", tick.by.name),
        (false, false) => format!("{} says not met · {at}", tick.by.name),
    })
}

/// The newest `stage` link among the Task's Runs' evidence, with the Run that registered it.
pub fn newest_stage(runs: &[TaskRun]) -> Option<(&TaskRun, &Artefact)> {
    runs.iter()
        .flat_map(|run| run.evidence.iter().map(move |link| (run, link)))
        .filter(|(_, link)| link.role == "stage" && link.removed.is_none())
        .max_by(|a, b| a.1.observed_at.cmp(&b.1.observed_at))
}

/// What Release's confirmation warns of: it is a warning, not a gate.
pub fn release_warning(unticked: &[String], unproved: &[String]) -> Option<String> {
    let list = |all: &[String]| all.join("; ");
    let parts: Vec<String> = [
        (!unticked.is_empty()).then(|| format!("No human has ticked: {}.", list(unticked))),
        (!unproved.is_empty()).then(|| format!("Not proved: {}.", list(unproved))),
    ]
    .into_iter()
    .flatten()
    .collect();
    (!parts.is_empty()).then(|| {
        format!(
            "{} You can still release: this is a warning, not a gate.",
            parts.join(" ")
        )
    })
}

fn one_line(draft: &Draft) -> String {
    let words = match (draft.kind, draft.text.is_empty()) {
        (Kind::Comment, _) => draft.text.clone(),
        (Kind::Replace, _) => format!("replace it with “{}”", draft.text),
        (Kind::Delete, true) => "delete this.".into(),
        (Kind::Delete, false) => format!("delete this. {}", draft.text),
    };
    words.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The note Send back starts from: the Checks not proved, each draft as one line, and the
/// criteria nobody ticked.
pub fn send_back_note(
    unproved: &[String],
    drafts: &[Draft],
    unticked: &[String],
    many_mrs: bool,
) -> String {
    let checks = unproved.iter().map(|name| {
        format!("The {name} check is not proved: its newest attempt is not what it should be. Make it pass, then run it again.")
    });
    let lines = (!drafts.is_empty()).then(|| {
        drafts
            .iter()
            .map(|d| format!("{}: {}", location_of(&d.anchor, many_mrs), one_line(d)))
            .collect::<Vec<_>>()
            .join("\n")
    });
    let criteria = (!unticked.is_empty()).then(|| {
        std::iter::once("These acceptance criteria are not ticked yet. Prove them, or say which need me to look:".to_string())
            .chain(unticked.iter().map(|c| format!("- {c}")))
            .collect::<Vec<_>>()
            .join("\n")
    });
    checks
        .chain(lines)
        .chain(criteria)
        .collect::<Vec<_>>()
        .join("\n\n")
}
