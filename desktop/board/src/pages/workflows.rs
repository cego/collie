//! The Workflows page: the Workflows and Personas a host reads, one view for the Flock (In
//! sync Machines share their definitions), and each one read in full. A port of
//! `WorkflowsPage.vue` and `desktop/src/shared/definitions-view.ts`.

use super::common::{Tone, code, heading, muted, related_tasks, toned};
use crate::App;
use collie_desktop_protocol::generated::{
    ConnectionUse, Connections, DefinitionsPayload, DefinitionsSuccess, Layer, Persona,
    PersonaLayer, Workflow, WorkflowInput,
};
use rune::{El, TextEdit, col, el, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, Divider, Kit, Markdown, TextInput,
};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::Hash;

/// A follow-up or card action a module's metadata declares.
#[derive(Debug, Clone, PartialEq)]
pub struct Offer {
    pub id: String,
    pub title: String,
    pub workflow: String,
    pub when: String,
}

/// The follow-ups and card actions a module's metadata declares; none where it says none, or
/// says them in another shape.
pub fn offers_of(metadata: &Value) -> Vec<Offer> {
    let offered = |v: &Value| -> Option<(String, String, String)> {
        Some((
            v.get("id")?.as_str()?.to_string(),
            v.get("title")?.as_str()?.to_string(),
            v.get("workflow")?.as_str()?.to_string(),
        ))
    };
    let list = |key: &str| -> Option<Vec<Value>> {
        match metadata.get(key) {
            None => Some(vec![]),
            Some(Value::Array(items)) => Some(items.clone()),
            Some(_) => None,
        }
    };
    let (Some(follow_ups), Some(actions)) = (list("followUps"), list("actions")) else {
        return vec![];
    };
    if !metadata.is_object() {
        return vec![];
    }
    let follow: Option<Vec<Offer>> = follow_ups
        .iter()
        .map(|v| {
            let (id, title, workflow) = offered(v)?;
            let when = match v.get("when")?.as_str()? {
                "succeeded" => "after it succeeds",
                "failed" => "after it fails",
                "always" => "after it ends",
                _ => return None,
            };
            Some(Offer {
                id,
                title,
                workflow,
                when: when.into(),
            })
        })
        .collect();
    let acts: Option<Vec<Offer>> = actions
        .iter()
        .map(|v| {
            let (id, title, workflow) = offered(v)?;
            Some(Offer {
                id,
                title,
                workflow,
                when: "on its card".into(),
            })
        })
        .collect();
    match (follow, acts) {
        (Some(mut follow), Some(acts)) => {
            follow.extend(acts);
            follow
        }
        _ => vec![],
    }
}

/// A module's Markdown is read rendered; anything else is code.
pub fn is_markdown(path: &str) -> bool {
    path.ends_with(".md")
}

#[derive(Default)]
pub struct Workflows {
    /// The installation read from and its Machine's name.
    pub from: Option<(String, String)>,
    pub read: Option<DefinitionsSuccess>,
    pub failed: Option<String>,
    /// The entry read in full: `workflow:<id>`, `persona:<name>` or `problem:<index>`.
    pub chosen: Option<String>,
    /// Whether a Workflow's raw metadata is shown, as today's `<details>` opens it.
    pub metadata_open: bool,
    pub schema_open: bool,
    pub filter: TextEdit,
    /// Which read of definitions is the one that counts.
    pub asked: u64,
}

fn layer_of(layer: &Layer) -> &'static str {
    match layer {
        Layer::Project => "project",
        Layer::User => "user",
        Layer::Shipped => "shipped",
    }
}

fn persona_layer(layer: &PersonaLayer) -> &'static str {
    match layer {
        PersonaLayer::Baseline => "baseline",
        PersonaLayer::User => "user",
        PersonaLayer::Project => "project",
    }
}

impl Workflows {
    /// The sidebar has opened this page: each opening reads again.
    pub fn opened(app: &mut App) {
        let from = app
            .machines
            .iter()
            .min_by_key(|m| m.machine.profile != "local")
            .map(|m| (m.machine.installation.clone(), m.machine.name.clone()));
        let state = &mut app.pages.workflows;
        state.asked += 1;
        let asked = state.asked;
        state.read = None;
        state.from = from.clone();
        state.failed = from
            .is_none()
            .then(|| "No Machine is connected".to_string());
        let (Some(core), Some((installation, _))) = (&app.core, from) else {
            return;
        };
        core.request(
            "definitions",
            DefinitionsPayload { installation },
            move |app: &mut App, read: Result<DefinitionsSuccess, _>| {
                let state = &mut app.pages.workflows;
                if state.asked != asked {
                    return;
                }
                match read {
                    Ok(read) => state.read = Some(read),
                    Err(why) => state.failed = Some(why.0),
                }
            },
        );
    }

    fn chosen(&self) -> Option<Chosen<'_>> {
        let read = self.read.as_ref()?;
        let id = self.chosen.as_deref()?;
        if let Some(id) = id.strip_prefix("workflow:") {
            return read
                .workflows
                .iter()
                .find(|w| w.id == id)
                .map(Chosen::Workflow);
        }
        if let Some(name) = id.strip_prefix("persona:") {
            return read
                .personas
                .iter()
                .find(|p| p.name == name)
                .map(Chosen::Persona);
        }
        if let Some(i) = id.strip_prefix("problem:") {
            let problem = read.problems.get(i.parse::<usize>().ok()?)?;
            return Some(Chosen::Problem(&problem.path, &problem.message));
        }
        None
    }
}

enum Chosen<'a> {
    Workflow(&'a Workflow),
    Persona(&'a Persona),
    Problem(&'a str, &'a str),
}

fn badge(k: &Kit, label: &str) -> El {
    Badge::new(label.to_string())
        .variant(BadgeVariant::Neutral)
        .build(k)
}

fn json(value: &Option<Value>) -> String {
    match value {
        None => "null".into(),
        Some(v) => serde_json::to_string_pretty(v).unwrap_or_default(),
    }
}

fn schema(k: &Kit, value: &Option<Value>) -> El {
    col()
        .w_full()
        .min_w(0.0)
        .padding(10.0)
        .radius(k.radius.sm)
        .fill(k.c.layer_02)
        .child(code(k, json(value)).w_full())
}

fn fence(path: &str, source: &str) -> String {
    let language = path.rsplit('.').next().unwrap_or("");
    let ticks = if source.contains("```") {
        "````"
    } else {
        "```"
    };
    format!("{ticks}{language}\n{source}\n{ticks}")
}

/// A Workflow's or Persona's title, what it is for, and where it was read, over a rule.
fn header(k: &Kit, title: &str, description: &str, facts: El, action: Option<El>) -> El {
    col()
        .w_full()
        .gap(10.0)
        .child(
            row()
                .w_full()
                .gap(12.0)
                .items_start()
                .child(
                    text(title.to_string())
                        .role("heading")
                        .font(
                            rune::TextStyle {
                                size: 22.0,
                                ..k.ty.ui_medium
                            }
                            .lh(28.0),
                        )
                        .color(k.c.text_strong)
                        .wrap()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                )
                .children(action),
        )
        .child(
            text(description.to_string())
                .font(k.ty.body)
                .color(k.c.text_base)
                .wrap()
                .w_full(),
        )
        .child(facts)
        .child(Divider::horizontal().build(k).mt(8.0))
}

fn path_text(k: &Kit, path: &str) -> El {
    text(path.to_string())
        .font(k.ty.text_small)
        .color(k.c.text_faint)
        .wrap_anywhere()
        .shrink()
        .selectable(true)
        .selection_color(k.selection())
}

fn local_definition<'a>(root: &'a Value, reference: &str) -> Option<&'a Value> {
    let fragment = reference.strip_prefix('#')?;
    let mut bytes = fragment.bytes();
    let mut decoded = Vec::with_capacity(fragment.len());
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let high = char::from(bytes.next()?).to_digit(16)?;
            let low = char::from(bytes.next()?).to_digit(16)?;
            decoded.push((high * 16 + low) as u8);
        } else {
            decoded.push(byte);
        }
    }
    let pointer = String::from_utf8(decoded).ok()?;
    if !(pointer.starts_with("/$defs/") || pointer.starts_with("/definitions/")) {
        return None;
    }
    if pointer
        .split('~')
        .skip(1)
        .any(|token| !token.starts_with(['0', '1']))
    {
        return None;
    }
    root.pointer(&pointer)
}

fn fold_input_schema<'a, T: Copy + Eq + Hash>(
    root: &'a Value,
    extra_unsupported: &[&str],
    leaf: impl Fn(&'a Map<String, Value>) -> Option<Vec<T>>,
) -> Option<Vec<T>> {
    enum Visit<'a> {
        Schema(&'a Value),
        Own(&'a Map<String, Value>),
        Remember(&'a str),
        Join(usize),
        Meet(usize),
    }

    // WARNING: a None result is unbounded: it absorbs a Join and yields to any bounded part of a Meet.
    let mut results: Vec<Option<Vec<T>>> = Vec::new();
    let mut references: HashMap<&str, Option<Option<Vec<T>>>> = HashMap::new();
    let mut pending = vec![Visit::Schema(root)];
    while let Some(visit) = pending.pop() {
        let (schema, whole) = match visit {
            Visit::Schema(schema) => (schema.as_object()?, true),
            Visit::Own(schema) => (schema, false),
            Visit::Remember(reference) => {
                references.insert(reference, results.last().cloned());
                continue;
            }
            Visit::Join(branches) => {
                let children = results.split_off(results.len() - branches);
                let mut seen = HashSet::new();
                let bounded = children.into_iter().collect::<Option<Vec<_>>>();
                results.push(bounded.map(|children| {
                    children
                        .into_iter()
                        .flatten()
                        .filter(|item| seen.insert(*item))
                        .collect()
                }));
                continue;
            }
            Visit::Meet(parts) => {
                let children = results.split_off(results.len() - parts);
                results.push(children.into_iter().flatten().next());
                continue;
            }
        };
        if ["$dynamicRef", "$recursiveRef", "if", "not"]
            .iter()
            .chain(extra_unsupported)
            .any(|keyword| schema.contains_key(*keyword))
        {
            return None;
        }
        if whole && let Some(Value::Array(parts)) = schema.get("allOf") {
            pending.push(Visit::Meet(parts.len() + 1));
            pending.extend(parts.iter().rev().map(Visit::Schema));
            pending.push(Visit::Own(schema));
            continue;
        }
        match (
            schema.get("$ref"),
            schema.get("anyOf"),
            schema.get("oneOf"),
            schema.get("type"),
        ) {
            (Some(Value::String(reference)), None, None, None) => {
                let reference = reference.as_str();
                match references.get(reference) {
                    Some(Some(result)) => {
                        results.push(result.clone());
                        continue;
                    }
                    Some(None) => return None,
                    None => {}
                }
                let target = local_definition(root, reference)?;
                references.insert(reference, None);
                pending.push(Visit::Remember(reference));
                pending.push(Visit::Schema(target));
            }
            (None, Some(Value::Array(branches)), None, None)
            | (None, None, Some(Value::Array(branches)), None)
                if !branches.is_empty() =>
            {
                pending.push(Visit::Join(branches.len()));
                pending.extend(branches.iter().rev().map(Visit::Schema));
            }
            (None, None, None, _) => results.push(leaf(schema)),
            _ => return None,
        }
    }
    results.pop()?
}

fn declared_types(root: &Value) -> Option<Vec<&str>> {
    const TYPES: [&str; 7] = [
        "array", "boolean", "integer", "null", "number", "object", "string",
    ];
    fold_input_schema(root, &["allOf"], |schema| match schema.get("type")? {
        Value::String(kind) if TYPES.contains(&kind.as_str()) => Some(vec![kind.as_str()]),
        Value::Array(kinds) if !kinds.is_empty() => {
            let mut ordered = Vec::new();
            for kind in kinds {
                let kind = kind.as_str().filter(|kind| TYPES.contains(kind))?;
                if !ordered.contains(&kind) {
                    ordered.push(kind);
                }
            }
            Some(ordered)
        }
        _ => None,
    })
}

pub fn kind_of(schema: Option<&Value>) -> String {
    schema
        .and_then(declared_types)
        .map_or_else(|| "anything".into(), |types| types.join(" or "))
}

fn finite_candidates(schema: &Map<String, Value>) -> Option<Vec<&Value>> {
    static TRUE: Value = Value::Bool(true);
    static FALSE: Value = Value::Bool(false);
    static NULL: Value = Value::Null;

    if let Some(value) = schema.get("const") {
        return Some(vec![value]);
    }
    if let Some(values) = schema.get("enum") {
        return Some(values.as_array()?.iter().collect());
    }

    let kinds = schema.get("type")?;
    let kinds = kinds
        .as_array()
        .map_or(std::slice::from_ref(kinds), Vec::as_slice);
    let mut values = Vec::new();
    for kind in kinds {
        match kind.as_str()? {
            "boolean" => values.extend([&TRUE, &FALSE]),
            "null" => values.push(&NULL),
            _ => return None,
        }
    }
    Some(values)
}

pub fn allowed_of(schema: Option<&Value>) -> Vec<(String, Option<String>)> {
    let Some(schema) = schema else {
        return vec![];
    };
    let Some(candidates) = fold_input_schema(schema, &[], finite_candidates) else {
        return vec![];
    };
    let Ok(validator) = jsonschema::draft202012::options().offline().build(schema) else {
        return vec![];
    };
    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .filter(|value| seen.insert(*value))
        .filter_map(|value| {
            let evaluation = validator.evaluate(value);
            if !evaluation.is_valid() {
                return None;
            }
            let title = evaluation
                .iter_annotations()
                .filter(|entry| entry.instance_location.as_str().is_empty())
                .filter_map(|entry| {
                    let title = entry.annotations.value().get("title")?.as_str()?;
                    Some((entry.schema_location, title))
                })
                .min_by_key(|(location, _)| location.is_empty())
                .map(|(_, title)| title.to_owned());
            let written = match value.as_str() {
                Some(one) if !one.is_empty() && serde_json::from_str::<Value>(one).is_err() => {
                    one.to_string()
                }
                _ => value.to_string(),
            };
            Some((written, title))
        })
        .collect()
}

fn description_of(mut schema: &Value) -> Option<&str> {
    let root = schema;
    let mut seen = HashSet::new();
    loop {
        if let Some(description) = schema.get("description").and_then(Value::as_str) {
            return Some(description);
        }
        let reference = schema.get("$ref")?.as_str()?;
        if !seen.insert(reference) {
            return None;
        }
        schema = local_definition(root, reference)?;
    }
}

fn inputs(k: &Kit, declared: &[WorkflowInput], schema_open: bool) -> El {
    let mut section = col().w_full().gap(10.0).child(heading(k, "Inputs"));
    if declared.is_empty() {
        return section.child(muted(k, "None"));
    }
    for input in declared {
        let schema = input.schema.as_ref();
        let needed = if input.required {
            Badge::new("required")
                .variant(BadgeVariant::Accent)
                .build(k)
        } else {
            muted_word(k, "optional")
        };
        let inferred = match &input.strategy {
            Some(strategy) => format!("inferred by {strategy}"),
            None => "never inferred".into(),
        };
        let line = row()
            .w_full()
            .flex_wrap()
            .gap(8.0)
            .center_y()
            .child(
                text(input.name.clone())
                    .font(k.ty.mono)
                    .color(k.c.text_strong),
            )
            .child(needed)
            .child(muted_word(k, &kind_of(schema)))
            .child(muted_word(k, &inferred));
        let about = schema.and_then(description_of).map(|d| {
            text(d.to_string())
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .wrap()
                .w_full()
        });
        let allowed = allowed_of(schema);
        let values = (!allowed.is_empty()).then(|| {
            col()
                .w_full()
                .gap(4.0)
                .children(allowed.into_iter().map(|(value, title)| {
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(badge(k, &value))
                        .children(title.map(|t| muted_word(k, &t)))
                }))
        });
        section = section.child(
            col()
                .key(format!("input-{}", input.name))
                .role("group")
                .label(input.name.clone())
                .w_full()
                .gap(6.0)
                .py(4.0)
                .child(line)
                .children(about)
                .children(values)
                .children(input.limits.iter().map(|limit| muted(k, limit.clone()))),
        );
    }
    let toggle = if schema_open { "Hide" } else { "Show" };
    section
        .child(
            row().w_full().child(
                Button::new(format!("{toggle} the JSON Schema behind these inputs"))
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .expanded(schema_open)
                    .on_press(|app: &mut App| {
                        let state = &mut app.pages.workflows;
                        state.schema_open = !state.schema_open;
                    })
                    .build(k)
                    .key("schema-toggle")
                    .label(format!("{toggle} the JSON Schema behind these inputs")),
            ),
        )
        .children(schema_open.then(|| {
            let whole = declared
                .iter()
                .map(|input| {
                    (
                        input.name.clone(),
                        input.schema.clone().unwrap_or(Value::Null),
                    )
                })
                .collect();
            schema(k, &Some(Value::Object(whole)))
        }))
}

fn muted_word(k: &Kit, word: &str) -> El {
    text(word.to_string())
        .font(k.ty.text_small)
        .color(k.c.text_muted)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Uses {
    pub name: String,
    pub with: String,
    pub without: String,
}

fn connection_name(id: &str) -> String {
    match id {
        "gitlab" => "GitLab",
        "github" => "GitHub",
        "linear" => "Linear",
        "helle" => "Helle",
        "slack" => "Slack",
        other => other,
    }
    .to_string()
}

/// The Connections a Workflow uses, from its host's `connectionUses` and its own metadata.
pub fn connections_of(uses: &[ConnectionUse], one: &Workflow) -> Vec<Uses> {
    let declared = one
        .metadata
        .get("connections")
        .and_then(|c| serde_json::from_value::<Connections>(c.clone()).ok());
    let (mut needs, mut used) = (BTreeMap::new(), BTreeMap::new());
    for c in uses
        .iter()
        .filter(|u| u.id == one.id)
        .map(|u| u.connections.clone())
        .chain(declared)
    {
        for (id, need) in c.needs.unwrap_or_default() {
            needs.entry(id).or_insert(need);
        }
        for (id, one) in c.uses.unwrap_or_default() {
            used.entry(id).or_insert(one);
        }
    }
    // A needed Connection is there whenever the Workflow runs, so it has no fallback.
    used.retain(|id, _| !needs.contains_key(id));
    needs
        .into_iter()
        .map(|(id, need)| Uses {
            name: connection_name(&id),
            with: need.with,
            without: "Does not start without it".into(),
        })
        .chain(used.into_iter().map(|(id, used)| Uses {
            name: connection_name(&id),
            with: used.with,
            without: format!("Without it: {}", used.without),
        }))
        .collect()
}

fn connections(k: &Kit, uses: &[Uses]) -> El {
    let mut section = col()
        .key("connections")
        .w_full()
        .gap(8.0)
        .child(heading(k, "Connections it uses"));
    if uses.is_empty() {
        return section.child(muted(k, "None"));
    }
    for one in uses {
        section = section.child(
            col()
                .w_full()
                .gap(2.0)
                .child(
                    text(one.name.clone())
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_base),
                )
                .child(muted(k, one.with.clone()))
                .child(muted(k, one.without.clone())),
        );
    }
    section
}

fn workflow(
    k: &Kit,
    one: &Workflow,
    state: &Workflows,
    uses: &[ConnectionUse],
    narrow: bool,
) -> El {
    let metadata_open = state.metadata_open;
    let start = state.from.as_ref().map(|(installation, _)| {
        let (installation, id) = (installation.clone(), one.id.clone());
        Button::new("Start a Run…")
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Small)
            .disabled(one.broken.is_some())
            .on_press(move |app: &mut App| app.start_workflow(&installation, &id))
            .build(k)
            .key("start-run")
            .label("Start a Run…")
    });
    let facts = row()
        .w_full()
        .flex_wrap()
        .gap(8.0)
        .center_y()
        .child(badge(k, layer_of(&one.layer)))
        .child(text(one.id.clone()).font(k.ty.mono).color(k.c.text_muted))
        .child(text("·").font(k.ty.text_small).color(k.c.text_faint))
        .child(path_text(k, &one.path));
    let mut article = col().key("workflow").w_full().gap(28.0).child(header(
        k,
        &one.title,
        &one.description,
        facts,
        start,
    ));
    if let Some(broken) = &one.broken {
        article = article.child(
            col()
                .key("broken")
                .role("alert")
                .w_full()
                .padding(12.0)
                .gap(4.0)
                .radius(k.radius.md)
                .fill(k.c.danger.bg)
                .child(
                    text("Won't construct")
                        .font(k.ty.ui_medium)
                        .color(k.c.danger.fg),
                )
                .child(toned(k, broken.clone(), Tone::Bad)),
        );
    }
    let inputs = inputs(k, &one.inputs, state.schema_open);
    let offers = offers_of(&one.metadata);
    let mut offered = col()
        .key("offers")
        .w_full()
        .gap(8.0)
        .child(heading(k, "Offers"));
    if offers.is_empty() {
        offered = offered.child(muted(k, "None"));
    }
    for offer in &offers {
        offered = offered.child(
            row()
                .w_full()
                .flex_wrap()
                .gap(6.0)
                .center_y()
                .child(
                    text(offer.title.clone())
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_base),
                )
                .child(
                    text(format!("starts {} {}", offer.workflow, offer.when))
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                ),
        );
    }
    let inputs_and_offers = col().gap(28.0).child(inputs).child(offered);
    let connections = connections(k, &connections_of(uses, one));
    let sections = if narrow {
        col().child(inputs_and_offers.w_full()).child(connections)
    } else {
        row()
            .flex_wrap()
            .child(inputs_and_offers.w(360.0).grow(1.0).shrink().min_w(0.0))
            .child(connections.w(300.0))
    };
    article = article.child(sections.w_full().gap(24.0).items_start());
    for (title, drawn) in [("Result", &one.success), ("Failure", &one.error)] {
        let mut part = col()
            .w_full()
            .gap(8.0)
            .child(heading(k, title))
            .child(schema(k, &drawn.schema));
        for limit in &drawn.limits {
            part = part.child(muted(k, limit.clone()));
        }
        article = article.child(part);
    }
    let mut options = col()
        .w_full()
        .gap(6.0)
        .child(heading(k, "Settled by the host"));
    for option in &one.options {
        options = options.child(
            row()
                .w_full()
                .gap(12.0)
                .items_start()
                .child(
                    text(option.name.clone())
                        .font(k.ty.mono)
                        .color(k.c.text_base)
                        .w(180.0),
                )
                .child(muted(k, option.meaning.clone()).grow(1.0).shrink()),
        );
    }
    article = article.child(options).child(
        col()
            .key("metadata")
            .w_full()
            .gap(8.0)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .child(heading(k, "Metadata"))
                    .child(
                        Button::new(if metadata_open { "Hide" } else { "Show" })
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .expanded(metadata_open)
                            .on_press(|app: &mut App| {
                                let state = &mut app.pages.workflows;
                                state.metadata_open = !state.metadata_open;
                            })
                            .build(k)
                            .key("metadata-toggle")
                            .label(if metadata_open {
                                "Hide metadata"
                            } else {
                                "Show metadata"
                            }),
                    ),
            )
            .children(metadata_open.then(|| schema(k, &Some(one.metadata.clone())))),
    );
    for file in &one.files {
        let shown = if is_markdown(&file.path) {
            Markdown::new(file.text.clone()).build(k)
        } else {
            Markdown::new(fence(&file.path, &file.text)).build(k)
        };
        article = article.child(
            col()
                .key(format!("file-{}", file.path))
                .role("group")
                .label(file.path.clone())
                .w_full()
                .radius(k.radius.md)
                .border(1.0, k.c.border_muted)
                .clip_rounded(k.radius.md)
                .child(
                    el().w_full()
                        .px(14.0)
                        .py(8.0)
                        .fill(k.c.layer_02)
                        .child(path_text(k, &file.path)),
                )
                .child(Divider::horizontal().build(k))
                .child(col().w_full().px(16.0).py(14.0).child(shown)),
        );
    }
    article
}

fn persona(k: &Kit, one: &Persona) -> El {
    let mut facts = row()
        .w_full()
        .flex_wrap()
        .gap(8.0)
        .center_y()
        .child(badge(k, persona_layer(&one.layer)))
        .child(path_text(k, &one.path));
    if let Some(base) = &one.extends {
        facts = facts
            .child(text("·").font(k.ty.text_small).color(k.c.text_faint))
            .child(
                text(format!("extends {base}"))
                    .font(k.ty.text_small)
                    .color(k.c.text_muted),
            );
    }
    col()
        .key("persona")
        .w_full()
        .max_w(760.0)
        .gap(20.0)
        .child(header(k, &one.name, &one.description, facts, None))
        .child(Markdown::new(one.body.clone()).build(k))
}

fn list_heading(k: &Kit, title: &str) -> El {
    heading(k, title).px(10.0).pt(12.0).pb(4.0)
}

fn entry(
    k: &Kit,
    state: &Workflows,
    id: String,
    name: &str,
    layer: Option<&str>,
    about: Option<&str>,
    broken: bool,
) -> El {
    let chosen = state.chosen.as_deref() == Some(id.as_str());
    let named = row()
        .w_full()
        .gap(6.0)
        .items_start()
        .child(
            text(name.to_string())
                .font(k.ty.text_small_medium)
                .color(if broken { k.c.danger.fg } else { k.c.text_base })
                .wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .children(layer.map(|layer| muted_word(k, layer)));
    let item = col()
        .key(format!("entry-{id}"))
        .role("button")
        .label(name.to_string())
        .focusable(true)
        .focus_selected(chosen)
        .w_full()
        .px(10.0)
        .py(7.0)
        .gap(2.0)
        .radius(k.radius.sm)
        .hover_fill(k.c.layer_01)
        .on_press(move |app: &mut App| {
            let state = &mut app.pages.workflows;
            if state.chosen.as_deref() != Some(id.as_str()) {
                state.chosen = Some(id.clone());
                state.schema_open = false;
                state.metadata_open = false;
            }
        })
        .child(named)
        .children(about.filter(|a| !a.is_empty()).map(|a| {
            text(a.to_string())
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap()
                .w_full()
        }));
    if chosen {
        item.fill(k.c.layer_02)
    } else {
        item
    }
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>, width: f32) -> El {
    if matches!(
        app.board.dialog,
        Some(crate::board::Dialog::Queued { card: None, .. })
    ) {
        crate::board::dialog(app, k, layer);
    }
    let state = &app.pages.workflows;
    let from = state.from.as_ref().map(|(_, name)| name.as_str());
    let Some(read) = &state.read else {
        let said = match &state.failed {
            Some(why) => toned(k, why.clone(), Tone::Bad).key("read-failed"),
            None => muted(k, "Reading…"),
        };
        return col().key("workflows-page").padding(20.0).child(said);
    };
    let wanted = state.filter.text.trim().to_lowercase();
    let named = |words: &[&str]| words.iter().any(|w| w.to_lowercase().contains(&wanted));
    let workflows: Vec<&Workflow> = read
        .workflows
        .iter()
        .filter(|w| named(&[&w.id, &w.title, &w.description]))
        .collect();
    let personas: Vec<&Persona> = read.personas.iter().filter(|p| named(&[&p.name])).collect();
    let persona_errors: Vec<_> = read.errors.iter().filter(|error| named(&[error])).collect();
    let problems: Vec<(usize, &str)> = read
        .problems
        .iter()
        .enumerate()
        .map(|(i, p)| (i, p.path.as_str()))
        .filter(|(_, path)| named(&[path]))
        .collect();
    let mut items = col()
        .w_full()
        .gap(2.0)
        .child(list_heading(k, &format!("Workflows · {}", workflows.len())));
    for one in workflows.iter().copied() {
        items = items.child(entry(
            k,
            state,
            format!("workflow:{}", one.id),
            &one.title,
            Some(layer_of(&one.layer)),
            Some(&one.description),
            one.broken.is_some(),
        ));
    }
    if !problems.is_empty() {
        items = items.child(list_heading(k, "Would not load"));
        for &(i, path) in &problems {
            items = items.child(entry(
                k,
                state,
                format!("problem:{i}"),
                path,
                None,
                None,
                true,
            ));
        }
    }
    items = items.child(list_heading(k, &format!("Personas · {}", personas.len())));
    for one in personas.iter().copied() {
        items = items.child(entry(
            k,
            state,
            format!("persona:{}", one.name),
            &one.name,
            Some(persona_layer(&one.layer)),
            None,
            false,
        ));
    }
    if workflows.is_empty()
        && personas.is_empty()
        && problems.is_empty()
        && persona_errors.is_empty()
    {
        items = items.child(
            muted(
                k,
                format!("Nothing matches “{}”.", state.filter.text.trim()),
            )
            .px(10.0),
        );
    }
    if !persona_errors.is_empty() {
        items = items.child(list_heading(k, "Personas that would not load"));
        for error in persona_errors {
            items = items.child(toned(k, error.clone(), Tone::Bad).px(10.0));
        }
    }
    let stacked = app.nav.page_width.is_some_and(|w| w < 600.0);
    let list = if stacked {
        col().w_full().h(200.0)
    } else {
        col().w(300.0).h_full()
    };
    let list = list
        .key("definitions-list")
        .padding(8.0)
        .gap(8.0)
        .border(1.0, k.c.border_muted)
        .child(
            TextInput::new(&state.filter)
                .label("Filter")
                .placeholder("Filter Workflows and Personas")
                .width(None)
                .on_edit(|app: &mut App| &mut app.pages.workflows.filter)
                .build(k)
                .key("filter"),
        )
        .child(
            text(format!("Read from {}", from.unwrap_or("this Machine")))
                .key("read-from")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .px(8.0)
                .pt(4.0),
        )
        .child(
            col()
                .key("definitions")
                .role("list")
                .label("Workflows and Personas")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(rune::ScrollSpec {
                    stick_bottom: false,
                })
                .child(items),
        );
    let detail = match state.chosen() {
        Some(Chosen::Workflow(one)) => workflow(
            k,
            one,
            state,
            read.connection_uses.as_deref().unwrap_or_default(),
            width <= 1180.0 || app.nav.page_width.is_some_and(|w| w < 1000.0),
        ),
        Some(Chosen::Persona(one)) => persona(k, one),
        Some(Chosen::Problem(path, message)) => col()
            .key("problem")
            .gap(8.0)
            .child(heading(k, "Would not load"))
            .child(code(k, path.to_string()))
            .child(toned(k, message.to_string(), Tone::Bad)),
        None => col()
            .key("nothing-chosen")
            .w_full()
            .max_w(440.0)
            .gap(8.0)
            .pt(80.0)
            .child(
                text("Choose a Workflow or a Persona to read it")
                    .font(k.ty.ui_medium)
                    .color(k.c.text_base),
            )
            .child(muted(
                k,
                format!(
                    "A Workflow shows its Inputs, what it gives back, what it offers next and its \
                     files. A Persona shows its instructions. {} Workflows and {} Personas are read \
                     from {}.",
                    read.workflows.len(),
                    read.personas.len(),
                    from.unwrap_or("this Machine")
                ),
            )),
    };
    let (page, definition) = if stacked {
        (col(), col().w_full().min_h(0.0))
    } else {
        (row(), col().h_full().min_w(0.0))
    };
    page.key("workflows-page")
        .label("Workflows")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .child(list)
        .child(collie_desktop_chat::glide::smooth::<App>(
            definition
                .key("definition")
                .grow(1.0)
                .scroll(rune::ScrollSpec {
                    stick_bottom: false,
                })
                .scroll_edge_fade(16.0)
                .child(
                    col()
                        .w_full()
                        .max_w(1200.0)
                        .px(28.0)
                        .py(24.0)
                        .gap(20.0)
                        .child(detail)
                        .children(related_tasks(
                            app,
                            k,
                            &state
                                .from
                                .iter()
                                .map(|(installation, _)| installation.clone())
                                .collect::<Vec<_>>(),
                            &[],
                        )),
                ),
            "definition",
        ))
}
