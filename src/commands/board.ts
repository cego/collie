import * as Arr from "effect/Array";
import { Clock, Effect } from "effect";
import { Command } from "effect/cli";
import { sectionOf, sentenceAt } from "../board-model";
import type { TaskView } from "../board-model";
import { boardSnapshot } from "../lifecycle";
import { answering } from "./shared";

export function boardLine(view: TaskView, now: number) {
  return Arr.join(
    [sectionOf(view), view.state, view.project, view.name, sentenceAt(view, now)],
    "\t",
  );
}

export const board = Command.make("board", {}, () =>
  answering((env) =>
    Effect.gen(function* () {
      const read = yield* boardSnapshot(env);
      if (!read.ok) {
        return read;
      }
      const now = yield* Clock.currentTimeMillis;
      const tasks = read.value.tasks;
      return {
        ok: true as const,
        data: { tasks, projects: read.value.projects ?? [] },
        human:
          tasks.length === 0
            ? "nothing on the board"
            : Arr.join(
                Arr.map(tasks, (view) => boardLine(view, now)),
                "\n",
              ),
      };
    }),
  ),
).pipe(Command.withDescription("Every Task on this Herd's board, as the host serves it"));
