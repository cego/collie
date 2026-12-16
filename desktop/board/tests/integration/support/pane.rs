//! A pane on a core that speaks Desktop's own NDJSON frames: its `terminal` stream opens the
//! pane and draws a prompt, and every `terminalSend` input is kept. Nothing reaches a real pane.

use collie_desktop_board::App;
use collie_desktop_protocol::client::Client;
use rune::Runtime;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The bracketed paste the pane's program turned on, as Claude Code and Codex do.
pub const BRACKETED: &[u8] = b"\x1b[?2004h$ ";

pub type Change = Box<dyn FnOnce(&mut App) + Send>;
pub type Queued = Arc<Mutex<Vec<Change>>>;
/// What reached the pane: each `terminal.input`'s text, in order.
pub type Typed = Arc<Mutex<Vec<String>>>;
/// How many times a pane was given back: each `Interrupt` of its stream.
pub type Released = Arc<Mutex<usize>>;

/// What the core heard, pane by pane.
#[derive(Default)]
pub struct PaneLog {
    /// Each `terminal` stream asked for: its pane id and the agent it names.
    pub asked: Vec<(String, Option<String>)>,
    /// Each `terminal.input`: the pane it names and its text.
    pub typed: Vec<(String, String)>,
    /// The pane id of each stream given back.
    pub released: Vec<String>,
}

pub type Panes = Arc<Mutex<PaneLog>>;

/// A core whose `terminal` stream opens the pane and draws `BRACKETED`, and which keeps the
/// text of every `terminalSend` input and echoes it on that pane, as a shell does.
pub fn pane_core() -> (Client, Typed) {
    let (client, typed, _) = pane_core_released();
    (client, typed)
}

/// `pane_core`, counting each pane given back.
pub fn pane_core_released() -> (Client, Typed, Released) {
    let (client, typed, released, _) = pane_core_logged();
    (client, typed, released)
}

/// `pane_core`, keeping what each pane was asked, sent and given back.
pub fn pane_core_logged() -> (Client, Typed, Released, Panes) {
    let (shell_reads, core_writes) = std::io::pipe().unwrap();
    let (core_reads, shell_writes) = std::io::pipe().unwrap();
    let typed: Typed = Arc::default();
    let types = typed.clone();
    let released: Released = Arc::default();
    let gives = released.clone();
    let log: Panes = Arc::default();
    let logs = log.clone();
    std::thread::spawn(move || {
        let mut out = core_writes;
        let mut streams = std::collections::HashMap::new();
        for line in BufReader::new(core_reads).lines() {
            let Ok(line) = line else { return };
            let frame: Value = serde_json::from_str(&line).unwrap();
            if frame["_tag"] == "Interrupt" {
                *gives.lock().unwrap() += 1;
                if let Some(pane) = streams.get(&frame["requestId"].to_string()) {
                    logs.lock().unwrap().released.push(String::clone(pane));
                }
            }
            match frame["tag"].as_str() {
                Some("terminal") => {
                    let payload = &frame["payload"];
                    let pane = payload["pane"].as_str().unwrap_or_default().to_string();
                    streams.insert(frame["id"].to_string(), pane.clone());
                    let agent = payload["agent"].as_str().map(String::from);
                    logs.lock().unwrap().asked.push((pane, agent));
                    use base64::Engine;
                    let bytes = base64::engine::general_purpose::STANDARD.encode(BRACKETED);
                    let chunk = json!({"_tag": "Chunk", "requestId": frame["id"], "values": [
                        {"_tag": "Opened", "at": {"session": null, "workspace": "Front door",
                            "tab": null, "pane": "wTJ:p1"}},
                        {"_tag": "Frame", "bytes": bytes},
                    ]});
                    writeln!(out, "{chunk}").unwrap();
                }
                Some("terminalSend") => {
                    let command = &frame["payload"]["command"];
                    if command["type"] == "terminal.input" {
                        let text = command["text"].as_str().unwrap_or_default().to_string();
                        let pane = frame["payload"]["pane"].as_str().unwrap_or_default();
                        logs.lock()
                            .unwrap()
                            .typed
                            .push((pane.to_string(), text.clone()));
                        if let Some((stream, _)) = streams.iter().find(|(_, p)| *p == pane) {
                            use base64::Engine;
                            let bytes = base64::engine::general_purpose::STANDARD.encode(&text);
                            let echo = json!({"_tag": "Chunk", "requestId": serde_json::from_str::<Value>(stream).unwrap(),
                                "values": [{"_tag": "Frame", "bytes": bytes}]});
                            writeln!(out, "{echo}").unwrap();
                        }
                        types.lock().unwrap().push(text);
                    }
                    let exit = json!({"_tag": "Exit", "requestId": frame["id"],
                        "exit": {"_tag": "Success", "value": null}});
                    writeln!(out, "{exit}").unwrap();
                }
                _ => {}
            }
        }
    });
    (
        Client::new(BufReader::new(shell_reads), shell_writes).unwrap(),
        typed,
        released,
        log,
    )
}

/// Every `terminal.input` the drawn panes sent, once each has sent all it was given: a mark
/// pasted into each arrives after the rest, as each pane sends in order.
pub fn typed_settled(runtime: &mut Runtime<App>, log: &Panes) -> Vec<(String, String)> {
    use collie_desktop_board::shell::panes::Side;
    const MARK: &str = "all-sent";
    let mut marked = Vec::new();
    let popped = (0..runtime.state.popped.len()).map(Side::Popped);
    for side in [Side::Shown, Side::Beside, Side::Step]
        .into_iter()
        .chain(popped)
    {
        if let Some(held) = runtime.state.pane_mut(side) {
            held.paste(MARK);
            marked.push(held.id.to_string());
        }
    }
    let by = Instant::now() + Duration::from_secs(5);
    let arrived = |log: &PaneLog| {
        marked.iter().all(|pane| {
            log.typed
                .iter()
                .any(|(to, text)| to == pane && text.contains(MARK))
        })
    };
    while !arrived(&log.lock().unwrap()) {
        assert!(Instant::now() < by, "a pane never sent its mark");
        std::thread::sleep(Duration::from_millis(5));
    }
    let log = log.lock().unwrap();
    log.typed
        .iter()
        .filter(|(_, text)| !text.contains(MARK))
        .cloned()
        .collect()
}

/// Applies what the pane's stream posted until `done` holds, or fails after a while.
pub fn until(runtime: &mut Runtime<App>, queued: &Queued, done: impl Fn(&App) -> bool) {
    let by = Instant::now() + Duration::from_secs(5);
    while !done(&runtime.state) {
        assert!(Instant::now() < by, "the pane never got there");
        let changes = std::mem::take(&mut *queued.lock().unwrap());
        changes
            .into_iter()
            .for_each(|change| change(&mut runtime.state));
        std::thread::sleep(Duration::from_millis(5));
    }
    runtime.invalidate();
    runtime.frame(1.0);
}

/// What the pane was sent within a moment, once `expected` inputs have arrived or it is up.
pub fn typed_after(typed: &Typed, expected: usize) -> Vec<String> {
    let by = Instant::now() + Duration::from_millis(if expected == 0 { 300 } else { 5000 });
    while typed.lock().unwrap().len() < expected.max(1) && Instant::now() < by {
        std::thread::sleep(Duration::from_millis(5));
    }
    typed.lock().unwrap().clone()
}
