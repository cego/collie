import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, test } from "bun:test";
import { Flow } from "../src/board-model";
import { epochMs } from "../src/time";
import { flowRows, inspectorOf, nodeAt, nodeName } from "../desktop/src/shared/flow";
import parity from "../desktop/fixtures/flow-parity.json";

const now = epochMs(parity.now);
const decodeFlow = Schema.decodeUnknownEffect(Flow);

for (const one of parity.cases) {
  test(`flowRows projects ${one.name} as desktop/board's flow::rows does`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const flow = yield* decodeFlow(one.flow);
        expect(
          Arr.map(flowRows(flow), (row) => ({
            run: row.run,
            name: row.name,
            title: row.title,
            nodes: Arr.map(row.nodes, (node) => node.id),
          })),
        ).toEqual(one.rows);
      }),
    ));

  for (const step of one.steps) {
    test(`${one.name}: ${step.node} is named and inspected as desktop/board says it`, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const flow = yield* decodeFlow(one.flow);
          const node = nodeAt(flow, step)!;
          const inspected = inspectorOf(flow, { ...step, item: null }, now, parity.timeZone)!;
          expect({
            name: nodeName(node),
            status: inspected.status,
            facts: inspected.facts,
          }).toEqual({ name: step.name, status: step.status, facts: step.facts });
        }),
      ));
  }
}
