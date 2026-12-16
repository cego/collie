use super::Record;
use super::act::{After, Sent, new_request};
use super::tabs::Target;
use super::view::{markdown, quiet, recorded_at, section};
use crate::App;
use collie_desktop_protocol::generated::{
    ActPayloadAction, Detail, Finding, Invoke, InvokeInput, InvokeTag, Selects, SetFinding,
    SetFindingTag,
};
use rune::{El, col, edit::TextEdit, row, text};
use rune_kit::{Button, ButtonVariant, Checkbox, Kit, TextArea};
use std::collections::HashMap;

#[derive(Default)]
pub struct Picker {
    choices: HashMap<String, bool>,
    dismissing: Option<String>,
    reason: TextEdit,
}

impl Picker {
    pub(super) fn refresh(&mut self, findings: &[Finding]) {
        self.choices = findings
            .iter()
            .filter(|f| matches!(f.status.as_deref(), Some("open" | "disputed")))
            .filter_map(|f| {
                let id = f.id.as_ref()?;
                let default = f
                    .suggested
                    .as_deref()
                    .map_or(matches!(f.severity.as_str(), "blocker" | "major"), |s| {
                        s == "fix"
                    });
                Some((id.clone(), self.choices.get(id).copied().unwrap_or(default)))
            })
            .collect();
        if self
            .dismissing
            .as_ref()
            .is_some_and(|id| !self.choices.contains_key(id))
        {
            self.dismissing = None;
        }
    }
}

fn settle(app: &mut App, id: String, reason: Option<String>) {
    let Some(record) = &mut app.record.open else {
        return;
    };
    record.findings.dismissing = None;
    let installation = record.installation.clone();
    let action = ActPayloadAction::SetFinding(SetFinding {
        tag: SetFindingTag::SetFinding,
        run_id: record.run.clone(),
        id,
        reason,
    });
    app.act_in_record(installation, action, After::Nothing);
}

fn dismiss(picker: &Picker, id: String, at: usize, k: &Kit) -> El {
    if picker.dismissing.as_ref() != Some(&id) {
        return Button::new("Dismiss")
            .variant(ButtonVariant::Ghost)
            .on_press(move |app: &mut App| {
                if let Some(record) = &mut app.record.open {
                    record.findings.dismissing = Some(id.clone());
                    record.findings.reason = TextEdit::default();
                }
            })
            .build(k)
            .key(format!("finding-dismiss-{at}"));
    }
    let reason = picker.reason.text.trim().to_owned();
    col()
        .gap(6.0)
        .w_full()
        .child(
            TextArea::new(&picker.reason)
                .width(None)
                .placeholder("Why dismiss this finding?")
                .label("Dismissal reason")
                .auto_grow(1, 4)
                .on_edit(|app: &mut App| {
                    &mut app
                        .record
                        .open
                        .as_mut()
                        .expect("open record")
                        .findings
                        .reason
                })
                .build(k)
                .key("finding-reason"),
        )
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new("Dismiss")
                        .disabled(reason.is_empty())
                        .on_press(move |app: &mut App| {
                            settle(app, id.clone(), Some(reason.clone()))
                        })
                        .build(k)
                        .key("finding-confirm"),
                )
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .on_press(|app: &mut App| {
                            if let Some(record) = &mut app.record.open {
                                record.findings.dismissing = None;
                            }
                        })
                        .build(k),
                ),
        )
}

pub(super) fn pane(record: &Record, detail: &Detail, k: &Kit) -> El {
    let picker = &record.findings;
    let many_offers: Vec<_> = record
        .offers
        .iter()
        .filter(|o| {
            o.selects == Some(Selects::Many) && o.run.as_ref().is_none_or(|run| run == &record.run)
        })
        .collect();
    let one_offers: Vec<_> = record
        .offers
        .iter()
        .filter(|o| {
            o.selects == Some(Selects::One) && o.run.as_ref().is_none_or(|run| run == &record.run)
        })
        .collect();
    let mut selected = Vec::new();
    let mut body = Vec::new();
    for (at, f) in detail.findings.iter().enumerate() {
        let place = f.file.clone().map(|file| {
            let line = f.line.map(|l| l as u32);
            let recorded = recorded_at(detail.reviewed.as_ref(), f);
            let said = match (line, &recorded) {
                (Some(l), Some((change, _))) => {
                    format!("{file}:{l} at {}", change.head.get(..7).unwrap_or(""))
                }
                (Some(l), None) => format!("{file}:{l}"),
                (None, _) => file.clone(),
            };
            let target = Target { file, line };
            Button::new(said)
                .variant(ButtonVariant::Ghost)
                .on_press_tx(move |app: &mut App, tx| match recorded.clone() {
                    Some((change, spot)) => app.open_finding(at, change, spot),
                    None => app.follow(target.clone(), tx),
                })
                .build(k)
                .key(format!("finding-go-{at}"))
        });

        let disposition = f.disposition.as_ref();
        let mut status = f.severity.clone();
        for part in [
            f.id.as_ref(),
            f.status.as_ref(),
            f.basis.as_ref(),
            f.suggested.as_ref(),
            disposition.and_then(|d| d.reason.as_ref()),
        ]
        .into_iter()
        .flatten()
        {
            status.push_str(" · ");
            status.push_str(part);
        }
        let mut item = col()
            .key(format!("finding-{at}"))
            .gap(4.0)
            .w_full()
            .child(
                text(f.title.clone())
                    .key(format!("finding-title-{at}"))
                    .font(k.ty.ui_medium)
                    .color(k.c.text_strong)
                    .wrap()
                    .w_full(),
            )
            .child(
                quiet(status, k)
                    .key(format!("finding-status-{at}"))
                    .wrap()
                    .w_full(),
            )
            .children(place);
        for words in [&f.detail, &f.evidence, &f.note].into_iter().flatten() {
            item = item.child(markdown(words, k));
        }
        if let Some(id) = f.id.clone() {
            if let Some(&checked) = picker.choices.get(&id) {
                if !many_offers.is_empty() {
                    if checked {
                        selected.push(id.clone());
                    }
                    let choice = id.clone();
                    item = item.child(
                        Checkbox::new(checked)
                            .label(format!("Select {id}"))
                            .on_toggle(move |app: &mut App| {
                                if let Some(value) = app
                                    .record
                                    .open
                                    .as_mut()
                                    .and_then(|r| r.findings.choices.get_mut(&choice))
                                {
                                    *value = !*value;
                                }
                            })
                            .build(k)
                            .key(format!("finding-check-{at}")),
                    );
                }
                if !one_offers.is_empty() {
                    let mut actions = row().gap(8.0);
                    let mut reasons = Vec::new();
                    for offer in &one_offers {
                        let action = ActPayloadAction::Invoke(Invoke {
                            tag: InvokeTag::Invoke,
                            run_id: record.run.clone(),
                            offer: offer.id.clone(),
                            input: InvokeInput {},
                            head: None,
                            reviewed: None,
                        });
                        let installation = record.installation.clone();
                        let input = serde_json::json!({"findings": [&id]});
                        actions = actions.child(
                            Button::new(offer.title.clone())
                                .variant(ButtonVariant::Ghost)
                                .disabled(offer.unavailable.is_some())
                                .on_press(move |app: &mut App| {
                                    app.act_again(Sent {
                                        installation: installation.clone(),
                                        action: action.clone(),
                                        request: new_request(),
                                        input: Some(input.clone()),
                                        after: After::Nothing,
                                    });
                                })
                                .build(k)
                                .key(format!("finding-one-{}-{at}", offer.id)),
                        );
                        if let Some(why) = &offer.unavailable {
                            reasons.push(
                                quiet(format!("{}: {why}", offer.title), k)
                                    .key(format!("finding-one-why-{}-{at}", offer.id))
                                    .wrap()
                                    .w_full(),
                            );
                        }
                    }
                    item = item.child(actions.key(format!("finding-one-row-{at}")));
                    for note in reasons {
                        item = item.child(note);
                    }
                }
                item = item.child(dismiss(picker, id, at, k));
            } else if f.status.as_deref() == Some("dismissed") {
                item = item.child(
                    Button::new("Reopen")
                        .variant(ButtonVariant::Ghost)
                        .on_press(move |app: &mut App| settle(app, id.clone(), None))
                        .build(k)
                        .key(format!("finding-reopen-{at}")),
                );
            } else if let Some(run) = disposition.and_then(|d| d.run.clone()) {
                let machine = record.machine.clone();
                let installation = record.installation.clone();
                item = item.child(
                    Button::new(format!(
                        "{} · {run}",
                        disposition
                            .and_then(|d| d.offer.as_deref())
                            .unwrap_or("Taken")
                    ))
                    .variant(ButtonVariant::Ghost)
                    .on_press(move |app: &mut App| {
                        app.open_record(installation.clone(), run.clone(), machine.clone(), None)
                    })
                    .build(k)
                    .key(format!("finding-child-{at}")),
                );
            }
        }
        body.push(item);
    }
    for offer in many_offers {
        let action = ActPayloadAction::Invoke(Invoke {
            tag: InvokeTag::Invoke,
            run_id: record.run.clone(),
            offer: offer.id.clone(),
            input: InvokeInput {},
            head: None,
            reviewed: None,
        });
        let installation = record.installation.clone();
        let input = serde_json::json!({"findings":selected});
        body.push(
            Button::new(offer.title.clone())
                .variant(ButtonVariant::Submit)
                .disabled(selected.is_empty() || offer.unavailable.is_some())
                .on_press(move |app: &mut App| {
                    app.act_again(Sent {
                        installation: installation.clone(),
                        action: action.clone(),
                        request: new_request(),
                        input: Some(input.clone()),
                        after: After::Nothing,
                    });
                })
                .build(k)
                .key(format!("finding-take-{}", offer.id)),
        );
        if let Some(why) = &offer.unavailable {
            body.push(quiet(why, k));
        }
    }
    section("findings", "Findings", k, body)
}
