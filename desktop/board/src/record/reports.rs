use crate::App;
use crate::calls::CallError;
use crate::record::Kept;
use collie_desktop_protocol::generated::{
    Address, ArtefactCollection, ArtefactsPayload, CardDetailSuccess, LatestReport, Narrative,
    NarrativeState, Task,
};
use rune::{El, col, text};
use rune_kit::{Button, Kit, MenuItem};
use serde_json::json;

pub fn concise(source: &str) -> String {
    let words = source.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut sentences = 0;
    let mut chars = Vec::new();
    for ch in words.chars() {
        chars.push(ch);
        if matches!(ch, '.' | '!' | '?' | '。' | '！' | '？') {
            sentences += 1;
            if sentences == 2 {
                break;
            }
        }
    }
    if chars.len() > 360 {
        chars.truncate(359);
        chars.push('…');
    }
    chars.into_iter().collect::<String>().trim().into()
}

#[derive(Clone)]
pub enum Opens {
    At(Address),
    Shown(LatestReport),
}

fn shows(face: &LatestReport, report: &Narrative) -> bool {
    report.state == NarrativeState::Ready
        && face.title.as_ref() == Some(&report.title)
        && face.summary == report.summary
        && face.blocker == report.blocker
        && face.next_action == report.next_action
}

/// A card's latest report, as its face carries it or as a previous-version host's reports end.
pub struct CardReport {
    pub summary: String,
    pub blocker: Option<String>,
    pub next_action: Option<String>,
    pub state: NarrativeState,
    pub reason: Option<String>,
    pub opens: Option<(String, Opens)>,
    pub retries: Option<(String, String)>,
}

impl CardReport {
    pub fn of(task: &Task) -> Option<CardReport> {
        if let Some(face) = &task.latest_report {
            return Some(CardReport {
                summary: face.summary.clone(),
                blocker: face.blocker.clone(),
                next_action: face.next_action.clone(),
                state: face.state.clone(),
                reason: face.reason.clone(),
                opens: face.title.clone().map(|title| {
                    let opens = match &face.address {
                        Some(address) => Opens::At(address.clone()),
                        None => Opens::Shown(face.clone()),
                    };
                    (title, opens)
                }),
                retries: face
                    .retries
                    .as_ref()
                    .map(|one| (one.installation.clone(), one.run.clone())),
            });
        }
        let report = task.narratives.as_ref()?.last()?;
        Some(CardReport {
            summary: report.summary.clone(),
            blocker: report.blocker.clone(),
            next_action: report.next_action.clone(),
            state: report.state.clone(),
            reason: report.reason.clone(),
            opens: report
                .address
                .clone()
                .filter(|_| report.state == NarrativeState::Ready)
                .map(|address| (report.title.clone(), Opens::At(address))),
            retries: report
                .origin
                .as_ref()
                .map(|origin| (origin.installation.clone(), origin.run.clone())),
        })
    }
}

pub fn report(report: &CardReport, installation: &str, task: &str, k: &Kit) -> El {
    let mut block = col().w_full().gap(6.0);
    if let Some(blocker) = &report.blocker {
        block = block.child(
            text(format!("Blocker: {}", concise(blocker)))
                .font(k.ty.small)
                .color(k.c.warning.fg)
                .wrap()
                .w_full(),
        );
    }
    if let Some(action) = &report.next_action {
        block = block.child(
            text(format!("Next: {}", concise(action)))
                .font(k.ty.small)
                .color(k.c.text_base)
                .wrap()
                .w_full(),
        );
    }
    if let Some((title, opens)) = &report.opens {
        let (opens, installation, task) =
            (opens.clone(), installation.to_string(), task.to_string());
        block = block.child(
            Button::new("Open report")
                .on_press(move |app: &mut App| match &opens {
                    Opens::At(address) => app.open_report(address.clone()),
                    Opens::Shown(face) => {
                        app.open_latest_report(installation.clone(), task.clone(), face.clone())
                    }
                })
                .build(k)
                .label(format!("Open report: {title}"))
                .key("open-report"),
        );
    } else {
        let state = match report.state {
            NarrativeState::Preparing => "Preparing report".into(),
            NarrativeState::Failed => format!(
                "Report preparation failed: {}",
                report
                    .reason
                    .as_deref()
                    .unwrap_or("retry from the Run's material")
            ),
            _ => format!(
                "Report unavailable: {}",
                report
                    .reason
                    .as_deref()
                    .unwrap_or("its owner has not registered a retained report")
            ),
        };
        block = block.child(
            text(state)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap()
                .w_full(),
        );
    }
    block
}

/// A card's report actions for its menu: Open report, then retry and the legacy reader while it is not ready.
pub fn report_menu(task: &Task, installation: &str) -> (Option<MenuItem>, Vec<MenuItem>) {
    let report = CardReport::of(task);
    let open = report
        .as_ref()
        .and_then(|report| report.opens.clone())
        .map(|(title, opens)| {
            let (installation, task) = (installation.to_string(), task.id.clone());
            MenuItem::new(format!("Open report: {title}")).on_select(move |app: &mut App| {
                app.board.menu = None;
                match &opens {
                    Opens::At(address) => app.open_report(address.clone()),
                    Opens::Shown(face) => {
                        app.open_latest_report(installation.clone(), task.clone(), face.clone())
                    }
                }
            })
        });
    let recovered = !crate::record::tabs::recovery_of(
        task.park.as_ref().and_then(Option::as_ref),
        task.recovery.as_deref(),
        2,
    )
    .history
    .is_empty();
    let unready = report
        .as_ref()
        .is_none_or(|report| report.state != NarrativeState::Ready);
    if !(report.is_some() || recovered) || !unready {
        return (open, Vec::new());
    }
    let (installation, run) = report
        .and_then(|report| report.retries)
        .unwrap_or_else(|| (installation.to_string(), task.run.clone()));
    let (again, run_again) = (installation.clone(), run.clone());
    let rest = vec![
        MenuItem::new("Retry report preparation").on_select(move |app: &mut App| {
            app.board.menu = None;
            app.retry_reports(again.clone(), run_again.clone())
        }),
        MenuItem::new("Read recovery detail").on_select(move |app: &mut App| {
            app.board.menu = None;
            let machine = app
                .machines
                .iter()
                .find(|one| one.machine.installation == installation)
                .map(|one| one.machine.name.clone())
                .unwrap_or_else(|| installation.clone());
            app.open_record(installation.clone(), run.clone(), machine, Some("summary"));
        }),
    ];
    (open, rest)
}

impl App {
    pub fn retry_reports(&mut self, installation: String, run_id: String) {
        let Some(core) = self.core.clone() else {
            return;
        };
        core.request(
            "artefacts",
            ArtefactsPayload {
                installation,
                run_id: Some(Some(run_id)),
                project: None,
                refresh: Some(Some(true)),
            },
            |app: &mut App, result: Result<ArtefactCollection, _>| {
                if let Err(why) = result {
                    app.warn(format!("Report preparation failed: {why}"));
                }
            },
        );
    }

    /// Opens the report a card's face showed, at the address its card's detail reads, unless a
    /// record opened or Open report was pressed again since.
    pub fn open_latest_report(&mut self, installation: String, task: String, shown: LatestReport) {
        let Some(core) = self.core.clone() else {
            return;
        };
        self.report_presses += 1;
        let (opened, pressed) = (self.opened, self.report_presses);
        core.request(
            "cardDetail",
            json!({"installation": installation, "task": task}),
            move |app: &mut App, read: Result<Option<CardDetailSuccess>, CallError>| {
                if app.opened != opened || app.report_presses != pressed {
                    return;
                }
                match read {
                    Ok(read) => match read.and_then(|detail| {
                        detail
                            .narratives
                            .into_iter()
                            .rev()
                            .find(|report| shows(&shown, report))
                            .and_then(|report| report.address)
                    }) {
                        Some(address) => app.open_report(address),
                        None => app.warn("Its report is no longer there.".into()),
                    },
                    Err(failed) => app.warn(failed.0),
                }
            },
        );
    }

    pub fn open_report(&mut self, address: Address) {
        self.board.opened = None;
        let expected = address.clone();
        let machine = self
            .machines
            .iter()
            .find(|one| one.machine.installation == address.installation)
            .map(|one| one.machine.name.clone())
            .unwrap_or_else(|| address.installation.clone());
        self.record.trail.clear();
        self.nav.returns_to = None;
        self.open_record_in(
            address.installation,
            address.run,
            machine,
            None,
            Some("artefacts"),
            Kept {
                selected: Some((address.id, address.revision)),
                report_only: true,
                ..Kept::default()
            },
        );
        if let Some(record) = &mut self.record.open {
            record.artefacts.expected_report = Some(expected);
        }
    }
}
