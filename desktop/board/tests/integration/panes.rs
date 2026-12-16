//! Go to pane's live path: `panes::opener` over a core that speaks Desktop's own NDJSON frames,
//! answering `terminal` as `openTerminal` does, then the record says what came of it. Nothing
//! here reaches a real pane.

use crate::support;

use collie_desktop_board::calls::Post;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::record::act::Notice;
use collie_desktop_board::shell::panes::{self, Side, Window};
use collie_desktop_board::{App, view};
use collie_desktop_protocol::client::Client;
use collie_desktop_terminal::view::Link;
use rune::{ClipboardContent, Env, Runtime};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use support::clock::FrameAt;
use support::pane::{Panes, Queued, pane_core_logged, typed_settled, until as drawn_until};
use support::{path_of, said, tap};

type Change = Box<dyn FnOnce(&mut App) + Send>;
/// Each frame the shell sent the core, when it arrived.
type Heard = Arc<Mutex<Vec<(Instant, Value)>>>;

/// A core that answers the `terminal` stream with `replies`, each sent after the shell acks
/// the one before, as Effect's RPC server waits on its acks; each `terminalSend` is answered,
/// and every frame the shell sent is handed back.
fn core(replies: Vec<Value>) -> (Client, Heard) {
    let (shell_reads, core_writes) = std::io::pipe().unwrap();
    let (core_reads, shell_writes) = std::io::pipe().unwrap();
    let heard: Heard = Arc::default();
    let hears = heard.clone();
    std::thread::spawn(move || {
        let mut out = core_writes;
        let mut replies = replies.into_iter();
        let mut stream = None;
        for line in BufReader::new(core_reads).lines() {
            let Ok(line) = line else { return };
            let frame: Value = serde_json::from_str(&line).unwrap();
            hears.lock().unwrap().push((Instant::now(), frame.clone()));
            let next = match (frame["_tag"].as_str(), frame["tag"].as_str()) {
                (Some("Request"), Some("terminal")) => {
                    stream = Some(frame["id"].clone());
                    replies.next()
                }
                (Some("Ack"), _) => replies.next(),
                (Some("Request"), Some("terminalSend")) => {
                    let exit = json!({"_tag": "Exit", "requestId": frame["id"],
                        "exit": {"_tag": "Success", "value": null}});
                    writeln!(out, "{exit}").unwrap();
                    None
                }
                _ => None,
            };
            if let (Some(mut reply), Some(id)) = (next, stream.clone()) {
                reply["requestId"] = id;
                writeln!(out, "{reply}").unwrap();
            }
        }
    });
    (
        Client::new(BufReader::new(shell_reads), shell_writes).unwrap(),
        heard,
    )
}

fn chunk(values: Vec<Value>) -> Value {
    json!({"_tag": "Chunk", "values": values})
}

fn opened() -> Value {
    json!({"_tag": "Opened", "at": {"session": null, "workspace": "Front door", "tab": null,
        "pane": "wTJ:p1"}})
}

fn success() -> Value {
    json!({"_tag": "Exit", "exit": {"_tag": "Success"}})
}

fn failure(reason: &str) -> Value {
    json!({"_tag": "Exit", "exit": {"_tag": "Failure", "cause": [{"_tag": "Fail",
        "error": {"_tag": "ActionFailed", "reason": reason}}]}})
}

/// An app whose panes open on `client`, its changes queued for the test to apply.
fn app(client: Client) -> (App, Arc<Mutex<Vec<Change>>>) {
    let queued: Arc<Mutex<Vec<Change>>> = Arc::default();
    let into = queued.clone();
    let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
    let mut app = App::default();
    app.go_to = Some(panes::opener(client, post));
    app.go_to_pane("i-vm".into(), "run-1".into(), "vm-mk".into());
    (app, queued)
}

/// Applies what the stream posted until `done` holds, or fails after a while.
fn until(app: &mut App, queued: &Arc<Mutex<Vec<Change>>>, done: impl Fn(&App) -> bool) {
    let by = Instant::now() + Duration::from_secs(5);
    while !done(app) {
        assert!(Instant::now() < by, "the pane never got there");
        let changes = std::mem::take(&mut *queued.lock().unwrap());
        changes.into_iter().for_each(|change| change(app));
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn link(app: &App) -> Link {
    app.terminal.as_ref().unwrap().link()
}

fn drawn(app: App) -> Runtime<App> {
    let mut runtime = Runtime::new(
        app,
        view,
        (1280.0, 860.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime
}

#[test]
fn a_stream_that_ends_without_saying_why_says_the_pane_disconnected() {
    let (client, _) = core(vec![chunk(vec![opened()]), success()]);
    let (mut app, queued) = app(client);
    until(&mut app, &queued, |app| {
        !matches!(link(app), Link::Connecting | Link::Live)
    });
    assert_eq!(
        link(&app),
        Link::Ended("the core closed the pane's stream".into())
    );
    let runtime = drawn(app);
    assert!(said(
        &runtime,
        "The pane disconnected: the core closed the pane's stream"
    ));
}

#[test]
fn a_pane_the_core_cannot_open_says_why_in_its_words() {
    let (client, _) = core(vec![failure("that Machine is not connected")]);
    let (mut app, queued) = app(client);
    until(&mut app, &queued, |app| link(app) != Link::Connecting);
    assert_eq!(
        link(&app),
        Link::Failed("that Machine is not connected".into())
    );
}

#[test]
fn a_socket_that_breaks_says_which_connection_broke() {
    let reason = "vm-mk's core: SocketError: An error occurred during Read";
    let (client, _) = core(vec![chunk(vec![opened()]), failure(reason)]);
    let (mut app, queued) = app(client);
    until(&mut app, &queued, |app| matches!(link(app), Link::Ended(_)));
    let runtime = drawn(app);
    assert!(said(
        &runtime,
        &format!("The pane disconnected: the connection to vm-mk's terminal broke ({reason})")
    ));
}

fn first_key_latency() -> Duration {
    let (client, heard) = core(vec![chunk(vec![opened()])]);
    let (mut app, queued) = app(client);
    until(&mut app, &queued, |app| link(app) == Link::Live);
    let pressed = Instant::now();
    app.terminal.as_mut().unwrap().paste("y");
    let by = Instant::now() + Duration::from_secs(5);
    let reached = loop {
        let found = heard.lock().unwrap().iter().find_map(|(at, frame)| {
            (frame["tag"] == "terminalSend" && frame["payload"]["command"]["text"] == "y")
                .then_some(*at)
        });
        if let Some(at) = found {
            break at;
        }
        assert!(Instant::now() < by, "the key never reached the core");
        std::thread::sleep(Duration::from_millis(1));
    };
    reached.duration_since(pressed)
}

#[test]
fn median_first_key_latency_to_the_core_is_under_20ms() {
    let mut samples: [Duration; 5] = std::array::from_fn(|_| first_key_latency());
    samples.sort_unstable();
    eprintln!("first key to terminalSend: {samples:?}");
    let median = samples[samples.len() / 2];
    assert!(median < Duration::from_millis(20), "{samples:?}");
}

const RUN: &str = "run-1.implement";
const PLANNER: &str = "run-1-plan-r1";
const BUILDER: &str = "run-1-imp-r1";

/// A Task whose planner waits on the human and whose builder works, both live.
fn two_agents() -> Value {
    json!({"machine": {"installation": "i-vm", "profile": "p-vm", "name": "vm-mk"},
        "message": {"_tag": "Snapshot", "installation": "i-vm", "build": "0.118.0",
        "protocol": 7, "files": true, "herds": [{"id": "h1"}], "tasks": [{
            "id": "t1", "name": "Front door", "project": "content", "state": "active",
            "steps": [], "sentence": "Front door is under way.", "age": "5m", "drift": null,
            "held": null, "heldBy": null, "decision": null, "agents": [
                {"name": PLANNER, "role": "planner", "status": "blocked", "now": null, "run": RUN},
                {"name": BUILDER, "role": "implementer", "status": "working", "now": null, "run": RUN}],
            "children": [], "mr": null, "branch": null, "disposition": null, "landed": false,
            "ended": null, "mrState": null, "planReady": false, "offer": null, "run": RUN,
            "runs": [RUN], "at": 0.0}],
        "seq": 1}})
}

fn live(app: &App, side: Side) -> bool {
    app.pane(side).is_some_and(|held| held.link() == Link::Live)
}

/// The Task's record open on Terminal, its pane live and drawn, over a core that keeps what
/// each pane is asked, sent and given back.
fn two_panes(harness: &Harness<App>) -> (Runtime<App>, Queued, Panes) {
    panes_of(harness, two_agents())
}

fn panes_of(harness: &Harness<App>, snapshot: Value) -> (Runtime<App>, Queued, Panes) {
    let (client, _, _, log) = pane_core_logged();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.apply(serde_json::from_value(snapshot).unwrap());
    app.go_to = Some(panes::opener(client, post));
    app.go_to_pane("i-vm".into(), RUN.into(), "vm-mk".into());
    let mut runtime = Runtime::new(
        app,
        view,
        (1720.0, 900.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    runtime.frame(0.0);
    drawn_until(&mut runtime, &queued, |app| live(app, Side::Shown));
    (runtime, queued, log)
}

fn tab_label(runtime: &Runtime<App>, agent: &str) -> String {
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some(&format!("agent-{agent}")))
        .and_then(|e| e.label)
        .unwrap_or_else(|| panic!("no tab for {agent}"))
}

/// The status glyph drawn on an agent's tab, by the state it draws.
fn glyph_of(runtime: &Runtime<App>, agent: &str) -> String {
    let tab = format!("agent-{agent}");
    let path = path_of(runtime, &tab).unwrap_or_else(|| panic!("no tab for {agent}"));
    runtime
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.path.starts_with(&format!("{path}/")))
        .find_map(|e| e.key?.strip_prefix("glyph-").map(String::from))
        .unwrap_or_else(|| panic!("no glyph on {agent}'s tab"))
}

fn pane_id(app: &App, side: Side) -> String {
    app.pane(side).expect("the pane").id.to_string()
}

/// The keys of the strip's tabs, in the order drawn.
fn strip(runtime: &Runtime<App>) -> Vec<String> {
    runtime
        .elements()
        .into_iter()
        .filter(|e| !e.exiting && e.path.contains("/agent-tabs/"))
        .filter_map(|e| e.key.filter(|key| key.starts_with("agent-")))
        .collect()
}

#[test]
fn a_task_whose_board_entry_carries_a_chat_shows_the_task_chat_tab_before_its_agents() {
    let harness = Harness::new();
    let mut chatting = two_agents();
    chatting["message"]["tasks"][0]["chat"] = json!({"terminal": "t1-chat",
        "harness": "claude", "model": "opus", "status": "working"});
    let (runtime, _, log) = panes_of(&harness, chatting);
    assert_eq!(
        strip(&runtime),
        [
            "agent-t1-chat".to_string(),
            format!("agent-{PLANNER}"),
            format!("agent-{BUILDER}")
        ]
    );
    assert_eq!(tab_label(&runtime, "t1-chat"), "Task chat, working");
    assert_eq!(glyph_of(&runtime, "t1-chat"), "Running");
    let shown = pane_id(&runtime.state, Side::Shown);
    assert_eq!(
        log.lock().unwrap().asked,
        [(shown, Some(PLANNER.to_string()))],
        "opening the record attached the Task chat"
    );
    let (without, _, _) = panes_of(&Harness::new(), two_agents());
    assert_eq!(
        strip(&without),
        [format!("agent-{PLANNER}"), format!("agent-{BUILDER}")]
    );
}

#[test]
fn the_strip_names_each_agent_and_choosing_another_gives_the_first_back_keeping_its_status() {
    let harness = Harness::new();
    let (mut runtime, queued, log) = two_panes(&harness);
    assert_eq!(tab_label(&runtime, PLANNER), "planner, blocked");
    assert_eq!(tab_label(&runtime, BUILDER), "implementer, working");
    assert_eq!(glyph_of(&runtime, PLANNER), "NeedsYou");
    assert_eq!(glyph_of(&runtime, BUILDER), "Running");
    let first = pane_id(&runtime.state, Side::Shown);
    assert_eq!(
        log.lock().unwrap().asked,
        [(first.clone(), Some(PLANNER.to_string()))]
    );
    let mut at = 2.0;
    tap(&mut runtime, &format!("agent-{BUILDER}"), &mut at);
    drawn_until(&mut runtime, &queued, |app| {
        live(app, Side::Shown) && app.pane(Side::Shown).unwrap().agent.as_deref() == Some(BUILDER)
    });
    let second = pane_id(&runtime.state, Side::Shown);
    let by = Instant::now() + Duration::from_secs(5);
    while log.lock().unwrap().released.is_empty() && Instant::now() < by {
        std::thread::sleep(Duration::from_millis(5));
    }
    let log = log.lock().unwrap();
    assert_eq!(log.asked[1], (second, Some(BUILDER.to_string())));
    assert_eq!(log.released, [first], "the first pane was not given back");
    assert_eq!(
        tab_label(&runtime, PLANNER),
        "planner, blocked",
        "the hidden tab lost the board's status"
    );
    assert_eq!(glyph_of(&runtime, PLANNER), "NeedsYou");
}

#[test]
fn choosing_a_tab_already_drawn_focuses_it_and_keeps_its_pane() {
    let harness = Harness::new();
    let (mut runtime, queued, _) = two_panes(&harness);
    let first = pane_id(&runtime.state, Side::Shown);
    let mut at = 2.0;
    tap(&mut runtime, &format!("agent-{PLANNER}"), &mut at);
    assert_eq!(
        pane_id(&runtime.state, Side::Shown),
        first,
        "choosing the shown tab opened its pane again"
    );
    tap(&mut runtime, "pane-shown/pane-split", &mut at);
    drawn_until(&mut runtime, &queued, |app| live(app, Side::Beside));
    let beside = pane_id(&runtime.state, Side::Beside);
    tap(&mut runtime, "pane-shown/terminal-grid", &mut at);
    tap(&mut runtime, &format!("agent-{BUILDER}"), &mut at);
    assert_eq!(runtime.state.focused_side(), Side::Beside);
    assert_eq!(
        (
            pane_id(&runtime.state, Side::Shown),
            pane_id(&runtime.state, Side::Beside)
        ),
        (first, beside),
        "choosing a drawn tab opened a pane again"
    );
}

#[test]
fn a_split_draws_and_attaches_two_panes_keys_reach_the_clicked_one_and_closing_keeps_it() {
    let harness = Harness::new();
    let (mut runtime, queued, log) = two_panes(&harness);
    let mut at = 2.0;
    tap(&mut runtime, "pane-shown/pane-split", &mut at);
    drawn_until(&mut runtime, &queued, |app| {
        live(app, Side::Shown) && live(app, Side::Beside)
    });
    assert!(path_of(&runtime, "pane-shown/terminal-grid").is_some());
    assert!(path_of(&runtime, "pane-beside/terminal-grid").is_some());
    let shown = pane_id(&runtime.state, Side::Shown);
    let beside = pane_id(&runtime.state, Side::Beside);
    assert_eq!(
        log.lock().unwrap().asked,
        [
            (shown.clone(), Some(PLANNER.to_string())),
            (beside.clone(), Some(BUILDER.to_string()))
        ]
    );
    assert!(log.lock().unwrap().released.is_empty());

    tap(&mut runtime, "pane-beside/terminal-grid", &mut at);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Text("y".into()),
        mods: rune::Mods::default(),
    });
    runtime.frame_at(at);
    assert_eq!(
        typed_settled(&mut runtime, &log),
        [(beside.clone(), "y".to_string())]
    );

    tap(&mut runtime, "pane-beside/pane-split", &mut at);
    assert!(
        path_of(&runtime, "pane-beside").is_none(),
        "the split stayed"
    );
    let kept = runtime.state.pane(Side::Shown).expect("a pane drawn");
    assert_eq!(
        (kept.id.to_string(), kept.agent.as_deref()),
        (beside, Some(BUILDER)),
        "closing the split did not keep the focused tab"
    );
    let by = Instant::now() + Duration::from_secs(5);
    while log.lock().unwrap().released.is_empty() && Instant::now() < by {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(log.lock().unwrap().released, [shown]);
}

type Asked = Arc<Mutex<Vec<(usize, Window)>>>;

fn windows(app: &mut App) -> Asked {
    let asked = Asked::default();
    let into = asked.clone();
    app.pop_window = Some(Box::new(move |n, window, _: &str| {
        into.lock().unwrap().push((n, window))
    }));
    asked
}

/// The `n`th pop-out window over the app's own state, which it is handed for each turn and
/// gives back, as Rune's shared windows share one state.
struct PopOut(Runtime<App>);

impl PopOut {
    fn new(n: usize) -> PopOut {
        let mut window = Runtime::new(
            App::default(),
            panes::popped,
            (900.0, 600.0),
            Env {
                system_dark: true,
                scale: 1.0,
            },
        );
        window.set_window_key(Some(&format!("pane-{n}")));
        PopOut(window)
    }

    fn turn(&mut self, main: &mut Runtime<App>, at: f64, act: impl FnOnce(&mut Runtime<App>)) {
        std::mem::swap(&mut self.0.state, &mut main.state);
        self.0.invalidate();
        self.0.frame_at(at);
        act(&mut self.0);
        self.0.invalidate();
        self.0.frame_at(at + 100.0);
        std::mem::swap(&mut self.0.state, &mut main.state);
    }

    fn label(&self, key: &str) -> String {
        let path = path_of(&self.0, key).unwrap_or_else(|| panic!("no {key} in the window"));
        self.0
            .elements()
            .into_iter()
            .find(|e| e.path == path)
            .and_then(|e| e.label)
            .unwrap_or_default()
    }
}

fn popped_planner(harness: &Harness<App>) -> (Runtime<App>, Queued, Panes, Asked, PopOut, String) {
    let (mut runtime, queued, log) = two_panes(harness);
    let asked = windows(&mut runtime.state);
    let planner = pane_id(&runtime.state, Side::Shown);
    let mut at = 2.0;
    tap(&mut runtime, "pane-shown/pane-pop-out", &mut at);
    assert_eq!(*asked.lock().unwrap(), [(0, Window::Open)]);
    let mut window = PopOut::new(0);
    window.turn(&mut runtime, at, |_| {});
    (runtime, queued, log, asked, window, planner)
}

#[test]
fn a_popped_out_pane_draws_in_its_own_window_and_stays_attached_on_the_board() {
    let harness = Harness::new();
    let (mut runtime, queued, log, _, mut window, planner) = popped_planner(&harness);
    assert!(
        path_of(&window.0, "pane-popped-0/terminal-grid").is_some(),
        "the window drew no pane"
    );
    assert_eq!(
        window.label("pane-popped-0/pane-status"),
        "Status: Waiting on you"
    );
    assert_eq!(pane_id(&runtime.state, Side::Popped(0)), planner);
    drawn_until(&mut runtime, &queued, |app| live(app, Side::Shown));
    assert_eq!(
        runtime.state.pane(Side::Shown).unwrap().agent.as_deref(),
        Some(BUILDER),
        "the record still draws the popped-out pane"
    );
    let builder = pane_id(&runtime.state, Side::Shown);
    assert_eq!(
        log.lock().unwrap().asked,
        [
            (planner.clone(), Some(PLANNER.to_string())),
            (builder.clone(), Some(BUILDER.to_string()))
        ]
    );

    runtime.state.back();
    runtime.invalidate();
    runtime.frame(3.0);
    assert!(
        runtime.state.record.open.is_none(),
        "the record stayed open"
    );
    let mut at = 10.0;
    window.turn(&mut runtime, at, |pop| {
        let (x, y) = pop
            .find(&path_of(pop, "pane-popped-0/terminal-grid").unwrap())
            .unwrap();
        pop.pointer_down(x, y);
        pop.frame_at(at + 20.0);
        pop.pointer_up(x, y);
        pop.frame_at(at + 40.0);
        pop.key(rune::KeyEvent {
            key: rune::Key::Text("x".into()),
            mods: rune::Mods::default(),
        });
    });
    let by = Instant::now() + Duration::from_secs(5);
    while !said(&window.0, "$ x") {
        assert!(
            Instant::now() < by,
            "the window never drew what its pane said"
        );
        let changes = std::mem::take(&mut *queued.lock().unwrap());
        changes
            .into_iter()
            .for_each(|change| change(&mut runtime.state));
        at += 200.0;
        window.turn(&mut runtime, at, |_| {});
        std::thread::sleep(Duration::from_millis(5));
    }
    let log = log.lock().unwrap();
    assert_eq!(log.typed, [(planner, "x".to_string())]);
    assert_eq!(
        log.released,
        [builder],
        "the popped-out pane was given back"
    );
}

#[test]
fn closing_the_pop_out_window_gives_its_pane_back_and_its_tab_draws_it_again() {
    let harness = Harness::new();
    let (mut runtime, queued, log, _, _, planner) = popped_planner(&harness);
    drawn_until(&mut runtime, &queued, |app| live(app, Side::Shown));
    runtime.state.pop_closed(0);
    let by = Instant::now() + Duration::from_secs(5);
    while !log.lock().unwrap().released.contains(&planner) {
        assert!(
            Instant::now() < by,
            "the closed window's pane was not given back"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(runtime.state.pane(Side::Popped(0)).is_none());
    let mut at = 20.0;
    tap(&mut runtime, &format!("agent-{PLANNER}"), &mut at);
    drawn_until(&mut runtime, &queued, |app| {
        live(app, Side::Shown) && app.pane(Side::Shown).unwrap().agent.as_deref() == Some(PLANNER)
    });
    let again = pane_id(&runtime.state, Side::Shown);
    assert_ne!(again, planner);
    assert!(path_of(&runtime, "pane-shown/terminal-grid").is_some());
    assert_eq!(
        log.lock().unwrap().asked.last(),
        Some(&(again, Some(PLANNER.to_string())))
    );
}

#[test]
fn choosing_the_tab_of_a_popped_out_pane_focuses_its_window_and_attaches_nothing_more() {
    let harness = Harness::new();
    let (mut runtime, queued, _, asked, _, _) = popped_planner(&harness);
    drawn_until(&mut runtime, &queued, |app| live(app, Side::Shown));
    let shown = pane_id(&runtime.state, Side::Shown);
    let mut at = 20.0;
    tap(&mut runtime, &format!("agent-{PLANNER}"), &mut at);
    assert_eq!(
        *asked.lock().unwrap(),
        [(0, Window::Open), (0, Window::Focus)]
    );
    assert_eq!(
        pane_id(&runtime.state, Side::Shown),
        shown,
        "a second pane was attached"
    );
    assert_eq!(
        runtime.state.pane(Side::Shown).unwrap().agent.as_deref(),
        Some(BUILDER)
    );
}

fn settle_all(harness: &Harness<App>, runtime: &mut Runtime<App>, queued: &Queued) {
    for _ in 0..20 {
        harness.settle(&mut runtime.state);
        let changes = std::mem::take(&mut *queued.lock().unwrap());
        changes
            .into_iter()
            .for_each(|change| change(&mut runtime.state));
        runtime.invalidate();
        runtime.frame(5.0);
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn reopening_the_record_of_a_popped_out_idle_agent_attaches_it_nowhere_else() {
    let harness = Harness::new();
    let mut only = two_agents();
    only["message"]["tasks"][0]["agents"] = json!([
        {"name": PLANNER, "role": "planner", "status": "idle", "now": null, "run": RUN}]);
    let (mut runtime, queued, log) = panes_of(&harness, only);
    let asked = windows(&mut runtime.state);
    let mut at = 2.0;
    tap(&mut runtime, "pane-shown/pane-pop-out", &mut at);
    assert_eq!(*asked.lock().unwrap(), [(0, Window::Open)]);
    let attached = log.lock().unwrap().asked.clone();
    runtime.state.back();
    runtime.invalidate();
    runtime.frame(3.0);
    runtime
        .state
        .go_to_pane("i-vm".into(), RUN.into(), "vm-mk".into());
    settle_all(&harness, &mut runtime, &queued);
    assert_eq!(
        log.lock().unwrap().asked,
        attached,
        "the popped-out agent was attached a second time"
    );
    assert!(runtime.state.pane(Side::Shown).is_none());
    assert!(path_of(&runtime, "pane-elsewhere/pane-show-window").is_some());
}

#[test]
fn with_every_agent_popped_out_each_tab_stays_and_focuses_its_own_window() {
    let harness = Harness::new();
    let (mut runtime, queued, _, asked, _, _) = popped_planner(&harness);
    drawn_until(&mut runtime, &queued, |app| live(app, Side::Shown));
    let mut at = 20.0;
    tap(&mut runtime, "pane-shown/pane-pop-out", &mut at);
    assert_eq!(
        *asked.lock().unwrap(),
        [(0, Window::Open), (1, Window::Open)]
    );
    tap(&mut runtime, &format!("agent-{PLANNER}"), &mut at);
    tap(&mut runtime, &format!("agent-{BUILDER}"), &mut at);
    assert_eq!(
        asked.lock().unwrap()[2..],
        [(0, Window::Focus), (1, Window::Focus)]
    );
    assert!(
        runtime.state.pane(Side::Shown).is_none(),
        "a popped-out agent was attached again"
    );
}

fn staged(id: &str, name: &str) -> Value {
    json!({"id": id, "name": name, "size": 4.0, "mediaType": "image/png",
        "path": format!("/home/mk/.local/state/collie-desktop/attachments/{id}")})
}

fn will_place(harness: &Harness<App>, name: &str) {
    harness.fake.will_answer(
        "stagePaths",
        Ok(json!([staged(&format!("aa/{name}"), name)])),
    );
    harness.fake.will_answer(
        "placeFiles",
        Ok(json!([format!("/srv/collie/uploads/aa/{name}")])),
    );
}

#[test]
fn files_dropped_or_pasted_on_a_pop_out_are_placed_on_its_machine_and_typed_into_its_pane() {
    let harness = Harness::new();
    let (mut runtime, queued, log, _, mut window, planner) = popped_planner(&harness);
    runtime.state.back();
    will_place(&harness, "shot.png");
    window.turn(&mut runtime, 10.0, |pop| {
        pop.drop_files(
            vec![PathBuf::from("/home/mk/shot.png")],
            Some((450.0, 300.0)),
        );
    });
    settle_all(&harness, &mut runtime, &queued);
    will_place(&harness, "notes.txt");
    window.turn(&mut runtime, 20.0, |pop| {
        pop.paste_content(
            ClipboardContent::new("").with_files(vec![PathBuf::from("/home/mk/notes.txt")]),
        );
    });
    settle_all(&harness, &mut runtime, &queued);
    assert_eq!(
        harness.fake.asked_of("placeFiles"),
        [
            json!({"installation": "i-vm", "ids": ["aa/shot.png"]}),
            json!({"installation": "i-vm", "ids": ["aa/notes.txt"]})
        ]
    );
    let typed = typed_settled(&mut runtime, &log);
    for name in ["shot.png", "notes.txt"] {
        assert!(
            typed.iter().any(|(pane, text)| *pane == planner
                && text.contains(&format!("/srv/collie/uploads/aa/{name}"))),
            "{name} was not typed into the pop-out's pane: {typed:?}"
        );
    }
}

fn launched(run: &str, agents: Value) -> Value {
    json!({"detail": {
        "id": run, "dir": "/runs/r1", "title": "Front door", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0, "unstable": 0, "byCollie": 0},
            "slices": {"done": 0, "total": 0}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "tail": {"_tag": "Text", "text": "", "truncated": false}, "logStart": 1,
        "agents": agents,
    }, "asOf": null, "bytes": 100})
}

#[test]
fn a_pop_outs_harness_and_model_arrive_after_its_record_has_closed() {
    let harness = Harness::new();
    let (mut runtime, queued, _, _, mut window, _) = popped_planner(&harness);
    assert!(path_of(&window.0, "pane-popped-0/pane-harness").is_none());
    runtime.state.back();
    harness.fake.push(
        "runDetail",
        Ok(launched(
            RUN,
            json!([{"operation": "plan", "agent": PLANNER, "harness": "codex", "model": null}]),
        )),
    );
    settle_all(&harness, &mut runtime, &queued);
    window.turn(&mut runtime, 30.0, |_| {});
    assert_eq!(
        window.label("pane-popped-0/pane-harness"),
        "Harness and model: codex · default"
    );
}

#[test]
fn sixteen_panes_pop_out_each_into_a_window_of_its_own_and_a_seventeenth_is_refused() {
    let harness = Harness::new();
    let mut many = two_agents();
    many["message"]["tasks"][0]["agents"] = (1..=17)
        .map(|n| {
            json!({"name": format!("run-1-imp-r{n}"), "role": "implementer",
            "status": "idle", "now": null, "run": RUN})
        })
        .collect();
    let (mut runtime, queued, _) = panes_of(&harness, many);
    let asked = windows(&mut runtime.state);
    let mut at = 2.0;
    let mut popped = Vec::new();
    for _ in 0..16 {
        drawn_until(&mut runtime, &queued, |app| live(app, Side::Shown));
        popped.push(pane_id(&runtime.state, Side::Shown));
        tap(&mut runtime, "pane-shown/pane-pop-out", &mut at);
    }
    assert_eq!(
        runtime
            .state
            .pane(Side::Popped(15))
            .map(|held| held.id.to_string()),
        popped.last().cloned(),
        "the sixteenth window does not hold the sixteenth pane"
    );
    drawn_until(&mut runtime, &queued, |app| live(app, Side::Shown));
    let seventeenth = pane_id(&runtime.state, Side::Shown);
    runtime.state.record.sending = true;
    tap(&mut runtime, "pane-shown/pane-pop-out", &mut at);
    assert_eq!(
        *asked.lock().unwrap(),
        (0..16).map(|n| (n, Window::Open)).collect::<Vec<_>>()
    );
    assert_eq!(pane_id(&runtime.state, Side::Shown), seventeenth);
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(
        said(&runtime, "Desktop holds 16 pop-out windows at once"),
        "the pane does not say why it stayed while an action is sending"
    );
    runtime.state.record.sending = false;
    runtime.state.record.notice = Some(Notice {
        said: "Comment posted".into(),
        failed: false,
        again: None,
    });
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(
        said(&runtime, "Desktop holds 16 pop-out windows at once"),
        "the action's reply takes the place of why the pane stayed"
    );
    let mut window = PopOut::new(15);
    window.turn(&mut runtime, at, |_| {});
    assert!(path_of(&window.0, "pane-popped-15/terminal-grid").is_some());
    runtime.state.pop_closed(0);
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(
        !said(&runtime, "Desktop holds 16 pop-out windows at once"),
        "the record still says to close a window once one is closed"
    );
    tap(&mut runtime, "pane-shown/pane-pop-out", &mut at);
    assert_eq!(pane_id(&runtime.state, Side::Popped(0)), seventeenth);
    assert_eq!(
        runtime
            .state
            .pane(Side::Popped(0))
            .and_then(|held| held.said.clone()),
        None,
        "the window just opened says to close one"
    );
}
