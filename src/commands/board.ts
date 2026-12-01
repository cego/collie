import * as Arr from "effect/Array";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { sectionOf } from "../board-model";
import type { TaskView } from "../board-model";
import { boardSnapshot } from "../lifecycle";
import { answering } from "./shared";

function line(view: TaskView) {
  return Arr.join([sectionOf(view), view.state, view.project, view.name, view.sentence], "\t");
}

export const board = Command.make("board", {}, () =>
  answering((env) =>
    boardSnapshot(env).pipe(
      Effect.map((read) => {
        if (!read.ok) {
          return read;
        }
        const tasks = read.value.tasks;
        return {
          ok: true as const,
          data: { tasks, projects: read.value.projects ?? [] },
          human: tasks.length === 0 ? "nothing on the board" : Arr.join(Arr.map(tasks, line), "\n"),
        };
      }),
    ),
  ),
).pipe(Command.withDescription("Every Task on this Herd's board, as the host serves it"));
