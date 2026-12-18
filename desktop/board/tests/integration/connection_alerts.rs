use crate::support;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::shell::Page;
use collie_desktop_board::{App, view};
use collie_desktop_protocol::generated::{FlockItem, Id};
use rune::{Env, Runtime};
use serde_json::{Value, json};
use support::clock::FrameAt;
use support::{flock_app, path_of, said, tap};

fn shown_runtime(app: App) -> Runtime<App> {
    let mut runtime = Runtime::new(
        app,
        view,
        (1440.0, 900.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime
}

fn item(value: Value) -> FlockItem {
    serde_json::from_value(value).unwrap()
}

fn alerts_item(profile: &str, name: &str, alerts: Value) -> FlockItem {
    item(json!({
        "_tag": "ConnectionAlerts",
        "machine": { "profile": profile, "name": name, "target": "mk@vm" },
        "alerts": alerts,
    }))
}

fn docker_broken() -> Value {
    json!([{
        "id": "docker",
        "state": "broken",
        "detail": "registry.cego.dk JWT expired",
        "fix": "docker login registry.cego.dk",
        "since": "2026-12-18T08:00:00Z"
    }])
}

fn keyed<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
    if node["key"] == key {
        return Some(node);
    }
    node["children"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|child| keyed(child, key))
}

fn banner_shown(runtime: &Runtime<App>) -> bool {
    path_of(runtime, "connection-alert-banner").is_some()
}

fn settings_badge(runtime: &Runtime<App>) -> Option<String> {
    let tree = runtime.accessibility_json();
    keyed(&tree, "nav-settings")
        .and_then(|row| row["description"].as_str())
        .map(String::from)
        .filter(|description| !description.is_empty())
}

#[test]
fn a_connection_alert_is_a_persistent_banner_above_every_page_and_its_action_opens_that_connection()
{
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.core = None;
    app.apply(alerts_item("p-vm", "vm", docker_broken()));
    let mut runtime = shown_runtime(app);

    assert!(banner_shown(&runtime), "the alert banner is drawn");
    assert!(said(&runtime, "Docker"));
    assert!(said(&runtime, "vm"));
    assert!(said(&runtime, "registry.cego.dk JWT expired"));
    assert!(said(&runtime, "docker login registry.cego.dk"));
    for page in [
        Page::Board,
        Page::Workflows,
        Page::Machines,
        Page::Schedules,
        Page::Usage,
        Page::Artefacts,
        Page::Settings,
    ] {
        runtime.update(|app, _| app.open_page(page));
        runtime.invalidate();
        runtime.frame_at(100.0);
        assert!(banner_shown(&runtime), "the banner stays above {page:?}");
    }
    runtime.update(|app, _| app.open_record("i-vm".into(), "r1".into(), "vm".into(), None));
    runtime.invalidate();
    runtime.frame_at(200.0);
    assert!(banner_shown(&runtime), "the banner stays above an open Run");

    let badge = settings_badge(&runtime).expect("the Settings sidebar row carries an indicator");
    assert!(!badge.is_empty());
    runtime.update(|app, _| app.open_page(Page::Board));
    runtime.invalidate();
    runtime.frame_at(300.0);
    let tree = runtime.accessibility_json();
    let button = keyed(&tree, "connection-alert-docker-settings").expect("the recovery action");
    assert_eq!(button["name"], "Open Docker in Settings");
    let mut at = 400.0;
    tap(&mut runtime, "connection-alert-docker-settings", &mut at);
    assert_eq!(runtime.state.nav.page, Page::Settings);
    assert_eq!(runtime.state.pages.settings.section, "Connections");
    assert_eq!(runtime.state.pages.settings.opened, Some(Id::Docker));
    runtime.invalidate();
    runtime.frame_at(1200.0);
    assert!(path_of(&runtime, "connection-details").is_some());
}

#[test]
fn an_empty_alert_list_or_a_removed_machine_takes_away_the_banner_and_the_indicator() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.core = None;
    app.apply(alerts_item("p-vm", "vm", docker_broken()));
    let mut runtime = shown_runtime(app);
    assert!(banner_shown(&runtime));
    assert!(settings_badge(&runtime).is_some());

    runtime.update(|app, _| app.apply(alerts_item("p-vm", "vm", json!([]))));
    runtime.invalidate();
    runtime.frame_at(1000.0);
    assert!(!banner_shown(&runtime));
    assert!(settings_badge(&runtime).is_none());

    runtime.update(|app, _| app.apply(alerts_item("p-vm", "vm", docker_broken())));
    runtime.invalidate();
    runtime.frame_at(2000.0);
    assert!(banner_shown(&runtime));
    runtime.update(|app, _| {
        app.apply(
            serde_json::from_value(json!({
                "_tag": "Removed",
                "machine": { "profile": "p-vm", "name": "vm", "target": "mk@vm" }
            }))
            .unwrap(),
        )
    });
    runtime.invalidate();
    runtime.frame_at(4000.0);
    assert!(!banner_shown(&runtime));
    assert!(settings_badge(&runtime).is_none());
}

#[test]
fn several_machines_alerting_on_one_connection_are_named_together() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.core = None;
    app.apply(alerts_item(
        "local",
        "mk-pc",
        json!([{
            "id": "docker",
            "state": "broken",
            "detail": "registry.cego.dk JWT expired",
            "fix": "docker login registry.cego.dk",
            "since": "2026-12-18T08:00:00Z"
        }]),
    ));
    app.apply(alerts_item("p-vm", "vm", docker_broken()));
    let runtime = shown_runtime(app);
    assert!(said(&runtime, "mk-pc"));
    assert!(said(&runtime, "vm"));
    let banner = path_of(&runtime, "connection-alert-docker").expect("one row for Docker");
    let elements = runtime.elements();
    let row = elements.iter().find(|e| e.path == banner).unwrap();
    let words = row.label.clone().unwrap_or_default();
    assert!(words.contains("Docker"), "{words}");
    assert!(words.contains("mk-pc") && words.contains("vm"), "{words}");
}

#[test]
fn an_alert_before_the_snapshot_names_the_machine_from_its_route() {
    let mut app = App::default();
    app.core = None;
    app.apply(item(json!({
        "_tag": "Routed",
        "machine": { "profile": "p-vm", "name": "vm", "target": "mk@vm" }
    })));
    app.apply(alerts_item("p-vm", "vm", docker_broken()));
    let runtime = shown_runtime(app);
    let banner = path_of(&runtime, "connection-alert-docker").expect("one Docker alert row");
    let elements = runtime.elements();
    let row = elements
        .iter()
        .find(|element| element.path == banner)
        .unwrap();
    let label = row.label.clone().unwrap_or_default();
    assert!(label.contains("vm"), "{label}");
    assert!(!label.contains("p-vm"), "{label}");
}

#[test]
fn a_routes_list_or_merge_takes_away_the_machines_connection_alerts() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.core = None;
    app.apply(alerts_item("p-vm", "vm", docker_broken()));
    let mut runtime = shown_runtime(app);
    assert!(banner_shown(&runtime));
    runtime.update(|app, _| {
        app.apply(item(json!({
            "_tag": "Merged",
            "machine": { "profile": "p-vm", "name": "vm", "target": "mk@vm" }
        })))
    });
    runtime.invalidate();
    runtime.frame_at(1000.0);
    assert!(!banner_shown(&runtime));
    assert!(settings_badge(&runtime).is_none());
    runtime.update(|app, _| app.apply(alerts_item("p-vm", "vm", docker_broken())));
    runtime.invalidate();
    runtime.frame_at(2000.0);
    assert!(banner_shown(&runtime));
    runtime.update(|app, _| app.apply(item(json!({ "_tag": "Routes", "profiles": ["local"] }))));
    runtime.invalidate();
    runtime.frame_at(4000.0);
    assert!(!banner_shown(&runtime));
    assert!(settings_badge(&runtime).is_none());
}

#[test]
fn a_settled_core_without_extra_alerts_still_clears_on_recovery() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.core = None;
    app.apply(alerts_item("p-vm", "vm", docker_broken()));
    let mut runtime = shown_runtime(app);
    runtime.update(|app, _| app.apply(alerts_item("p-vm", "vm", json!([]))));
    runtime.invalidate();
    runtime.frame_at(1000.0);
    assert!(!said(&runtime, "Docker"));
}
