import { Effect } from "effect";
import * as Struct from "effect/Struct";
import type { Mutable } from "effect/Types";
import type { CardDetail, RunningCheck, TaskView } from "./board-model";
import { stringifyJson } from "./json";

export type Tails = (log: string | null) => Effect.Effect<ReadonlyArray<string>>;

const checkFace = (check: RunningCheck) => Struct.omit(check, ["log", "lastLines"]);

export const faceOf = (view: TaskView) => {
  const face: Mutable<TaskView> = {
    ...view,
    check: view.check === undefined || view.check === null ? view.check : checkFace(view.check),
  };
  if (view.narratives !== undefined) {
    const latest = view.narratives.at(-1);
    face.narratives =
      latest === undefined ? [] : [Struct.omit(latest, ["address", "origin", "observedAt"])];
  }
  const returned: TaskView = face;
  return returned;
};

export const fullOf = (view: TaskView, tails: Tails) =>
  view.check === undefined || view.check === null
    ? Effect.succeed(view)
    : Effect.map(tails(view.check.log ?? null), (lastLines) => {
        const full: TaskView = {
          ...view,
          check: { ...view.check!, log: view.check!.log ?? null, lastLines },
        };
        return full;
      });

export const detailOf = (view: TaskView, tails: Tails) =>
  Effect.gen(function* () {
    const check =
      view.check === undefined || view.check === null
        ? null
        : {
            name: view.check.name,
            log: view.check.log ?? null,
            lastLines: yield* tails(view.check.log ?? null),
          };
    const content = { task: view.id, narratives: view.narratives ?? [], check };
    const detail: CardDetail = {
      ...content,
      revision: Bun.hash(stringifyJson(content)).toString(16),
    };
    return detail;
  });
