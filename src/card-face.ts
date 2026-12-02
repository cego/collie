import { Effect } from "effect";
import * as Struct from "effect/Struct";
import type { Mutable } from "effect/Types";
import type { CardDetail, RunningCheck, TaskView } from "./board-model";
import { stringifyJson } from "./json";

export type Tails = (log: string | null) => Effect.Effect<ReadonlyArray<string>>;

const checkFace = (check: RunningCheck) => Struct.omit(check, ["log", "lastLines"]);

// WARNING: kept by the view's identity, so a board diff still skips a card that was not rebuilt.
const faces = new WeakMap<TaskView, TaskView>();
const fulls = new WeakMap<TaskView, TaskView>();

export const faceOf = (view: TaskView) => {
  const known = faces.get(view);
  if (known !== undefined) {
    return known;
  }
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
  faces.set(view, returned);
  return returned;
};

export const fullOf = (view: TaskView, tails: Tails) => {
  const known = fulls.get(view);
  return known !== undefined || view.check === undefined || view.check === null
    ? Effect.succeed(known ?? view)
    : Effect.map(tails(view.check.log ?? null), (lastLines) => {
        const full: TaskView = {
          ...view,
          check: { ...view.check!, log: view.check!.log ?? null, lastLines },
        };
        fulls.set(view, full);
        return full;
      });
};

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
