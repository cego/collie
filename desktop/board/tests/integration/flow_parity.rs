//! `fixtures/flow-parity.json`, which `test/desktop-flow-parity.test.ts` holds `flow.ts` to:
//! the same Flows must give the same rows, Step names, statuses and facts here.

use collie_desktop_board::flow::actions::as_run;
use collie_desktop_board::flow::inspector::{facts_of, status_of, step_timing};
use collie_desktop_board::flow::{Spot, node_at, node_name, rows};
use collie_desktop_board::record::when::{epoch_ms, when_at};
use collie_desktop_protocol::generated::DetailFlow;
use serde_json::{Value, json};

const PARITY: &str = include_str!("../../../fixtures/flow-parity.json");

fn cases() -> (f64, Vec<Value>) {
    let parity: Value = serde_json::from_str(PARITY).unwrap();
    assert_eq!(parity["timeZone"], "UTC", "the facts below are said at UTC");
    let now = epoch_ms(parity["now"].as_str().unwrap()).unwrap();
    (now, parity["cases"].as_array().unwrap().clone())
}

fn flow_of(case: &Value) -> DetailFlow {
    serde_json::from_value(case["flow"].clone()).unwrap()
}

#[test]
fn rows_project_each_flow_as_flow_ts_does() {
    let (_, cases) = cases();
    for case in &cases {
        let flow = flow_of(case);
        let got: Vec<Value> = rows(&flow)
            .iter()
            .map(|row| {
                json!({
                    "run": row.run,
                    "name": row.name,
                    "title": row.title,
                    "nodes": row.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
                })
            })
            .collect();
        assert_eq!(Value::from(got), case["rows"], "{}", case["name"]);
    }
}

#[test]
fn steps_are_named_and_inspected_as_flow_ts_does() {
    let (now, cases) = cases();
    for case in &cases {
        let flow = flow_of(case);
        for step in case["steps"].as_array().unwrap() {
            let spot = Spot {
                run: step["run"].as_str().unwrap().into(),
                node: step["node"].as_str().unwrap().into(),
            };
            let node =
                node_at(&flow, &spot).unwrap_or_else(|| panic!("{}: no {spot:?}", case["name"]));
            let run = as_run(node);
            let timing = step_timing(&run, &node.runs, now);
            let facts: Vec<Value> = facts_of(&run, |iso| when_at(iso, now, |_| 0))
                .into_iter()
                .map(|f| json!({ "label": f.label, "value": f.value }))
                .collect();
            let got = json!({
                "name": node_name(node),
                "status": status_of(&run, timing.as_deref()),
                "facts": facts,
            });
            let want = json!({
                "name": step["name"],
                "status": step["status"],
                "facts": step["facts"],
            });
            assert_eq!(got, want, "{}: {spot:?}", case["name"]);
        }
    }
}
