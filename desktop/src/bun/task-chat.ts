import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Clock, Effect, Option } from "effect";
import type { TaskContextRead, TaskRunsRead } from "../../../src/task-context-model";
import { ownCheckout, taskContext } from "../../../src/task-chat";
import { callFlockTool } from "./flock-tools";
import type { FlockChat } from "./flock-tools";
import { reasonOf } from "./sent";

// WARNING: what the human said goes to the Task before the turn, so a Run's next Hand-over reads it.
export const taskFocus =
  <E extends { readonly message: string }>(
    read: (task: string) => Effect.Effect<TaskContextRead | null, E>,
  ) =>
  (flock: FlockChat) =>
    Effect.gen(function* () {
      const scope = flock.scope;
      if (scope === undefined) {
        return undefined;
      }
      const machine = Option.getOrUndefined(
        Arr.findFirst(flock.machines(), (one) => one.installation === scope.installation),
      );
      const board = machine?.board._tag === "Live" ? machine.board : undefined;
      const task = Option.getOrUndefined(
        Arr.findFirst(board?.tasks ?? [], (one) => one.id === scope.id),
      );
      const said = Str.trim(flock.said() ?? "");
      const kept =
        said === ""
          ? undefined
          : yield* callFlockTool(flock, "collie_do", {
              actions: [
                {
                  kind: "task_post",
                  task: machine === undefined ? scope.id : `${machine.name}:${scope.id}`,
                  text: said,
                },
              ],
            });
      const context = yield* read(scope.id).pipe(
        Effect.match({
          onFailure: (error) => ({ read: null, unread: reasonOf(error) }),
          onSuccess: (read) => ({ read }),
        }),
      );
      return taskContext({
        id: scope.id,
        machine: machine?.name,
        task,
        ...context,
        kept,
        now: yield* Clock.currentTimeMillis,
      });
    });

// WARNING: a Project is never a directory; only the Task's own checkout, and only on this Machine.
export const taskWorkdir =
  <E>(runs: (task: string) => Effect.Effect<TaskRunsRead | null, E>) =>
  (flock: FlockChat) =>
    Effect.gen(function* () {
      const scope = flock.scope;
      const here = Arr.some(
        flock.machines(),
        (one) => one.installation === scope?.installation && one.local === true,
      );
      if (scope === undefined || !here) {
        return undefined;
      }
      const read = yield* runs(scope.id).pipe(Effect.orElseSucceed(() => null));
      return yield* ownCheckout(Arr.map(read?.runs ?? [], (run) => run.checkout));
    });
