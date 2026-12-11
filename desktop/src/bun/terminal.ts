import * as Str from "effect/String";
import * as Socket from "effect/socket/Socket";
import * as Base64 from "effect/encoding/Base64";
import { pipe as pipe_ } from "effect/Function";
import { Deferred, Effect, Option, Queue, Result, Schema, Stream } from "effect";
import type { Cause } from "effect";
import { CommandLine } from "effect/process";
import type { PaneAt } from "../../../src/board-model";
import { Kind, connectOver, u32 } from "../../../src/hc";
import type { HcError } from "../../../src/hc";
import { ActionFailed } from "../shared/flock";
import type { TerminalCommand, TerminalEvent } from "../shared/flock";
import { focusOn, localRoute, spawned, stderrTail } from "./machine";
import type { Reached, ShellRoute } from "./machine";
import { CHILD_CWD, childEnv } from "./login-env";

const SSH_FAILED = 255;

const CORE_WINDOW = 256 * 1024;
const HISTORY = 1000;

const CoreClosed = Schema.fromJsonString(
  Schema.Struct({
    reason: Schema.String,
    exit_code: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  }),
);

const endedBy = (payload: Uint8Array) =>
  Option.match(Schema.decodeOption(CoreClosed)(new TextDecoder().decode(payload)), {
    onNone: () => "core closed the terminal",
    onSome: ({ reason, exit_code: code = null }) =>
      code === null ? reason : `${reason} with code ${code}`,
  });

const cells = (cols: number, rows: number) => {
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint16(0, cols, true);
  new DataView(size.buffer).setUint16(2, rows, true);
  return size;
};

interface Shown {
  readonly event: TerminalEvent;
  readonly channel: number;
  readonly bytes: number;
}

// WARNING: a terminal a whole window behind is attached again for a fresh paint, not drained of core's backlog.
export const attachCore = Effect.fn("Desktop.attachCore")(function* (
  command: ReadonlyArray<string>,
  machine: string,
  terminal: string,
  cols: number,
  rows: number,
) {
  const child = yield* spawned(() =>
    Bun.spawn([...command], {
      env: childEnv(),
      cwd: CHILD_CWD,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const said = yield* stderrTail(child.stderr);
  const socket = yield* Socket.fromTransformStream(
    Effect.succeed({
      readable: child.stdout,
      writable: new WritableStream<Uint8Array>({
        write: (chunk) => {
          void child.stdin.write(chunk);
          void child.stdin.flush();
        },
      }),
    }),
  );
  const failed = (error: HcError) => new ActionFailed({ reason: said() || error.message });
  const hc = yield* connectOver(socket, `${machine}'s core`, "by reader").pipe(
    Effect.mapError(failed),
  );
  yield* hc.call("hello", { generation: 1, framed: true }).pipe(Effect.mapError(failed));
  let size = { cols, rows };
  const attach = Effect.suspend(() =>
    hc.call("terminal.attach", { terminal, ...size, history: HISTORY }),
  ).pipe(
    Effect.mapError(failed),
    Effect.flatMap((attached) =>
      Effect.map(hc.channel(attached.channel), (frames) => ({ id: attached.channel, frames })),
    ),
  );
  let channel = yield* attach;
  let undrawn = 0;
  let ended = false;
  const shown = yield* Queue.unbounded<Shown, Cause.Done>();
  const end = (reason: string) =>
    Effect.suspend(() => {
      if (ended) {
        return Effect.void;
      }
      ended = true;
      return Queue.offer(shown, { event: { _tag: "Ended", reason }, channel: 0, bytes: 0 }).pipe(
        Effect.andThen(Queue.end(shown)),
      );
    });
  const repaint = Effect.gen(function* () {
    yield* hc.send(channel.id, Kind.CLOSE).pipe(Effect.ignore);
    yield* Queue.clear(shown);
    undrawn = 0;
    channel = yield* attach;
  });
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      for (;;) {
        const frame = yield* Queue.take(channel.frames);
        if (frame.kind === Kind.CLOSE) {
          return yield* end(endedBy(frame.payload));
        }
        if (frame.kind !== Kind.DATA) {
          continue;
        }
        undrawn += frame.payload.length;
        if (undrawn >= CORE_WINDOW) {
          yield* repaint;
        } else {
          yield* Queue.offer(shown, {
            event: { _tag: "Frame", bytes: Base64.encode(frame.payload) },
            channel: channel.id,
            bytes: frame.payload.length,
          });
        }
      }
    }).pipe(Effect.catch((refused) => end(refused.reason))),
  );
  yield* Effect.forkScoped(
    Effect.promise(() => child.exited).pipe(
      Effect.flatMap((code) =>
        end(
          code === SSH_FAILED
            ? `the connection to ${machine} dropped`
            : said() || `core's connection exited ${code}`,
        ),
      ),
    ),
  );
  const drawn = (one: Shown) =>
    one.bytes === 0 || one.channel !== channel.id
      ? Effect.void
      : Effect.sync(() => (undrawn -= one.bytes)).pipe(
          Effect.andThen(hc.send(one.channel, Kind.CREDIT, u32(one.bytes))),
          Effect.ignore,
        );
  const send = (command: TerminalCommand) => {
    switch (command.type) {
      case "terminal.input":
        return hc
          .send(channel.id, Kind.DATA, new TextEncoder().encode(command.text))
          .pipe(Effect.ignore);
      case "terminal.resize":
        size = { cols: command.cols, rows: command.rows };
        return hc
          .send(channel.id, Kind.RESIZE, cells(command.cols, command.rows))
          .pipe(Effect.ignore);
    }
  };
  return {
    events: Stream.fromQueue(shown).pipe(
      Stream.tap(drawn),
      Stream.map((one) => one.event),
    ),
    send,
  };
});

export const openTerminal = Effect.fn("Desktop.openTerminal")(function* (
  focused: Effect.Effect<PaneAt, ActionFailed>,
  route: Pick<ShellRoute, "machine" | "sh">,
  cols: number,
  rows: number,
) {
  const at = yield* focused;
  if (at.core === undefined) {
    return {
      events: Stream.succeed<TerminalEvent>({ _tag: "NoPane", at }),
      send: () => Effect.void,
    };
  }
  const local = route.machine.profile === "local";
  const command = yield* (local ? route : localRoute([], ""))
    .sh("herdr-core connect")
    .pipe(Effect.mapError((reason) => new ActionFailed({ reason })));
  const opened = yield* attachCore(
    command,
    route.machine.name,
    local ? at.core : `${route.machine.name}/${at.core}`,
    cols,
    rows,
  );
  return {
    events: Stream.concat(Stream.succeed<TerminalEvent>({ _tag: "Opened", at }), opened.events),
    send: opened.send,
  };
});

const paneAt: (
  door: Reached,
  request: string,
  target: { readonly runId?: string; readonly agent?: string; readonly terminal?: string },
) => Effect.Effect<PaneAt, ActionFailed> = (door, request, target) => {
  if (target.terminal !== undefined) {
    const { terminal } = target;
    return Effect.succeed({ session: null, workspace: terminal, tab: null, core: terminal });
  }
  if (target.runId === undefined) {
    return Effect.fail(new ActionFailed({ reason: "a pane names a Run or a core terminal" }));
  }
  return focusOn(door, request, target.runId, target.agent);
};

interface Held {
  readonly send: (command: TerminalCommand) => Effect.Effect<void>;
  readonly ended: Deferred.Deferred<void>;
}

const paneSet = () => {
  const open = new Map<string, Held>();
  const held = <E, R>(
    pane: string,
    opened: { readonly events: Stream.Stream<TerminalEvent, E, R>; readonly send: Held["send"] },
  ) => {
    const before = open.get(pane);
    if (before !== undefined) {
      Deferred.doneUnsafe(before.ended, Effect.void);
    }
    const mine: Held = { send: opened.send, ended: Deferred.makeUnsafe<void>() };
    open.set(pane, mine);
    return opened.events.pipe(
      Stream.interruptWhen(Deferred.await(mine.ended)),
      Stream.ensuring(Effect.sync(() => open.get(pane) === mine && open.delete(pane))),
    );
  };
  const send = (pane: string, command: TerminalCommand) =>
    open.get(pane)?.send(command) ??
    Effect.fail(new ActionFailed({ reason: `pane ${pane} is not open` }));
  return { held, send };
};

export const terminalRpcs = (
  doorOf: (installation: string) => Effect.Effect<Reached, ActionFailed>,
  routeOf: (profile: string) => Pick<ShellRoute, "machine" | "sh"> | undefined,
  uuid: Effect.Effect<string>,
) => {
  const panes = paneSet();
  return {
    terminal: ({
      installation,
      pane,
      cols,
      rows,
      ...target
    }: {
      readonly installation: string;
      readonly pane: string;
      readonly runId?: string;
      readonly agent?: string;
      readonly terminal?: string;
      readonly cols: number;
      readonly rows: number;
    }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const door = yield* doorOf(installation);
          const route = routeOf(door.machine.profile);
          if (route === undefined) {
            return yield* new ActionFailed({ reason: "that Machine is not connected" });
          }
          const opened = yield* openTerminal(paneAt(door, yield* uuid, target), route, cols, rows);
          return panes.held(pane, opened);
        }),
      ),
    terminalSend: ({
      pane,
      command,
    }: {
      readonly pane: string;
      readonly command: TerminalCommand;
    }) => panes.send(pane, command),
  };
};

const TERMINALS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["x-terminal-emulator", ["-e"]],
  ["gnome-terminal", ["--"]],
  ["konsole", ["-e"]],
  ["kitty", []],
  ["alacritty", ["-e"]],
  ["xterm", ["-e"]],
];

const appleString = (text: string) =>
  `"${pipe_(text, Str.replaceAll("\\", String.raw`\\`), Str.replaceAll('"', String.raw`\"`))}"`;

export const inTerminal = (
  command: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  which: (name: string) => string | null,
) => {
  if (platform === "darwin") {
    return [
      "osascript",
      "-e",
      `tell application "Terminal" to do script ${appleString(Result.getOrThrow(CommandLine.join(command)))}`,
      "-e",
      `tell application "Terminal" to activate`,
    ];
  }
  for (const [name, run] of TERMINALS) {
    const found = which(name);
    if (found !== null) {
      return [found, ...run, ...command];
    }
  }
  return null;
};

export const launched = (command: ReadonlyArray<string>) =>
  Effect.try(() =>
    Bun.spawn([...command], {
      env: childEnv(),
      cwd: CHILD_CWD,
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    }),
  ).pipe(
    Effect.flatMap((started) =>
      Effect.promise(() => started.exited).pipe(
        Effect.timeoutOption("1 second"),
        Effect.map(Option.match({ onNone: () => true, onSome: (code) => code === 0 })),
        Effect.ensuring(Effect.sync(() => started.unref())),
      ),
    ),
    Effect.orElseSucceed(() => false),
  );
