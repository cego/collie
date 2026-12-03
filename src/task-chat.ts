import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect, FileSystem, Result } from "effect";
import type { TaskView } from "./board-model";
import type { TaskContextRead } from "./task-context-model";
import { cardLine } from "./toolkit";

const ENDED = new Set<TaskView["state"]>(["failed", "stopped", "abandoned", "done"]);

// WARNING: a Run waiting on a question is still building; only held, parked or ended frees its code.
export const building = (task: TaskView) =>
  task.queued !== true &&
  !ENDED.has(task.state) &&
  task.held === null &&
  task.heldBy === null &&
  (task.park ?? null) === null;

const listed = (heading: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? [] : [heading, ...Arr.map(lines, (line) => `- ${line}`)];

export const taskContext = (input: {
  readonly id: string;
  readonly machine: string | undefined;
  readonly task: TaskView | undefined;
  readonly read: TaskContextRead | null;
  readonly unread?: string;
  readonly kept: string | undefined;
  readonly now: number;
}) => {
  const read = input.read ?? undefined;
  const name = read?.label ?? input.task?.name ?? input.id;
  const on = input.machine === undefined ? input.id : `${input.machine}:${input.id}`;
  const spec = read?.current ?? null;
  const posts = read?.activity.posts ?? [];
  const task = input.task;
  const run =
    task === undefined || task.queued === true ? undefined : `${input.machine ?? ""}:${task.run}`;
  return Arr.join(
    [
      `This is the chat of the Task "${name}" (${on}). You are a fresh agent seeded from its Task context, not any Run's agent; everything in the Flock is still in reach.`,
      `What the human says here is kept as a Task note, which the Task's next Hand-over reads. Never type into a Run's pane.`,
      ...(input.kept === undefined ? [] : [`Keeping their words as a Task note: ${input.kept}`]),
      task === undefined || run === undefined
        ? "No Run has started on this Task yet."
        : building(task)
          ? `A Slice is building on Run ${run}: act through Collie (Task notes, collie_hold, collie_do) and leave its code alone until the Run is held, finished or parked.`
          : `No Slice is building on Run ${run} (it is held, finished or parked), so you may edit its code.`,
      ...(input.unread === undefined
        ? []
        : [`Its Task context could not be read: ${input.unread}`]),
      ...listed("Goal:", [
        Str.trim(spec?.objective ?? "") || read?.instruction || task?.sentence || name,
      ]),
      ...listed("Done when:", spec?.done === null || spec?.done === undefined ? [] : [spec.done]),
      ...listed(
        "Tickets:",
        Arr.map(spec?.tickets ?? [], (ticket) => `${ticket.id} ${ticket.title}`),
      ),
      ...listed(
        "Decisions:",
        Arr.filterMap(posts, (post) =>
          post.kind === "decision" ? Result.succeed(`${post.text} (${post.id})`) : Result.failVoid,
        ),
      ),
      ...listed("Unresolved challenges:", read?.unresolved ?? []),
      ...listed(
        "Activity:",
        Arr.map(posts, (post) => `${post.at} ${post.actor.by} (${post.kind}): ${post.text}`),
      ),
      ...listed("Its card now:", task === undefined ? [] : [cardLine(task, input.now)]),
    ],
    "\n",
  );
};

// WARNING: a Run's worktree is removed when it settles, so only one still on disk counts.
export const ownCheckout = (paths: ReadonlyArray<string | null | undefined>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (const path of paths) {
      if (path != null && (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
        return path;
      }
    }
    return undefined;
  });
