import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { pipe as pipe_ } from "effect/Function";
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { platformLayer } from "../src/platform";
import type { PlatformServices } from "../src/platform";
import {
  Clock,
  Deferred,
  Effect,
  FileSystem,
  Option,
  Schedule,
  Stream,
  SubscriptionRef,
} from "effect";
import type { Duration, Scope } from "effect";
import type { BoardMessage, BoardSnapshot } from "../src/board-model";
import { signRelease } from "../src/signing";
import { flockStream, localRoute } from "../desktop/src/bun/machine";
import type { ShellRoute } from "../desktop/src/bun/machine";
import {
  addedOnceTested,
  doctorOn,
  onboardThrough,
  place,
  platformOf,
  ranWith,
  sshHosts,
  verifiedRunner,
} from "../desktop/src/bun/onboarding";
import { setupOffer } from "../desktop/src/bun/standing-setup";
import { applyItem, EMPTY_FLOCK, machineRows } from "../desktop/src/shared/flock";
import type { FlockItem, OnboardRun, OnboardStep } from "../desktop/src/shared/flock";
import { stringifyJson } from "../src/json";

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
};

const run = <A, E>(effect: Effect.Effect<A, E, PlatformServices | Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(platformLayer)));

const scratch = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "collie-onboarding-" }),
);

const releases = (files: Record<string, Uint8Array | string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const asked: Array<string> = [];
      const server = Bun.serve({
        port: 0,
        fetch: (request) => {
          const path = new URL(request.url).pathname;
          asked.push(path);
          const body = files[path];
          return body === undefined ? new Response("no", { status: 404 }) : new Response(body);
        },
      });
      return { base: `http://127.0.0.1:${server.port}`, asked, server };
    }),
    ({ server }) => Effect.promise(() => server.stop(true)),
  );

test("Machines are told apart by what uname says they are", () => {
  expect(platformOf("Linux x86_64")).toBe("linux-x64");
  expect(platformOf("Linux aarch64\n")).toBe("linux-arm64");
  expect(platformOf("Darwin arm64")).toBe("darwin-arm64");
  expect(platformOf("SunOS sparc")).toBeNull();
});

test("a runner is used only once its signature verifies, from the download or from the copy kept of it", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const key = pair();
      const bytes = new TextEncoder().encode("#!/bin/sh\necho runner\n");
      const served = yield* releases({
        "/0.40.0/collie-linux-x64": bytes,
        "/0.40.0/collie-linux-x64.sig": signRelease(bytes, key.privateKey),
      });
      const runner = yield* verifiedRunner(served.base, "0.40.0", "linux-x64", dir, key.publicKey);
      expect(runner.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(new TextDecoder().decode(runner.bytes)).toBe("#!/bin/sh\necho runner\n");

      served.asked.length = 0;
      yield* verifiedRunner(served.base, "0.40.0", "linux-x64", dir, key.publicKey);
      expect(served.asked).toEqual([]);
      yield* fs.writeFileString(`${dir}/0.40.0/collie-linux-x64`, "#!/bin/sh\necho changed\n");
      const tampered = yield* verifiedRunner(
        served.base,
        "0.40.0",
        "linux-x64",
        dir,
        key.publicKey,
      ).pipe(Effect.flip);
      expect(tampered).toContain("does not match its signature");
    }),
  ));

test("an unsigned runner, or one signed by another key, is refused and never kept", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const key = pair();
      const bytes = new TextEncoder().encode("#!/bin/sh\n");
      const unsigned = yield* releases({ "/0.40.0/collie-linux-x64": bytes });
      expect(
        yield* verifiedRunner(unsigned.base, "0.40.0", "linux-x64", dir, key.publicKey).pipe(
          Effect.flip,
        ),
      ).toContain("unsigned");
      const forged = yield* releases({
        "/0.40.0/collie-linux-x64": bytes,
        "/0.40.0/collie-linux-x64.sig": signRelease(bytes, pair().privateKey),
      });
      expect(
        yield* verifiedRunner(forged.base, "0.40.0", "linux-x64", dir, key.publicKey).pipe(
          Effect.flip,
        ),
      ).toContain("does not match its signature");
      expect(yield* fs.exists(`${dir}/0.40.0/collie-linux-x64`)).toBe(false);
    }),
  ));

const ONBOARD = `#!/bin/sh
[ "$*" = "--json onboard --to 0.40.0" ] || { echo "asked $*" >&2; exit 2; }
echo '{"event":"start","step":"system","title":"Checking for git, curl and openssl"}'
echo '{"event":"result","step":"system","status":"needs_root","detail":"git must be installed as root","command":"sudo apt-get install -y git"}'
echo '{"ok":false,"error":{"code":"operation_failed","message":"Not onboarded yet","details":{"ready":false,"steps":[]}}}'
exit 1
`;

test("onboarding puts the verified runner on the Machine and streams its steps, a root step with its command", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const home = `${dir}/home`;
      yield* fs.makeDirectory(home);
      const key = pair();
      const bytes = new TextEncoder().encode(ONBOARD);
      const uname = Str.trim(yield* Effect.promise(() => Bun.$`uname -sm`.text()));
      const platform = platformOf(uname)!;
      const served = yield* releases({
        [`/0.40.0/collie-${platform}`]: bytes,
        [`/0.40.0/collie-${platform}.sig`]: signRelease(bytes, key.privateKey),
      });
      const route = { ...localRoute([], "pc"), sh: localSh(home) };
      const runs: Array<OnboardRun> = [];
      const last = yield* onboardThrough(
        route,
        { version: "0.40.0", releases: served.base, runners: `${dir}/runners`, key: key.publicKey },
        (now) => Effect.sync(() => void runs.push(now)),
      );
      expect(last.ready).toBe(false);
      expect(last.steps).toEqual([
        {
          step: "runner",
          title: "Collie 0.40.0's runner, signed",
          status: "done",
          detail: `collie-${platform}, verified against Collie's release key`,
        },
        {
          step: "system",
          title: "Checking for git, curl and openssl",
          status: "needs_root",
          detail: "git must be installed as root",
          command: "sudo apt-get install -y git",
        },
      ]);
      expect(runs[0]!.steps).toEqual([
        { step: "runner", title: "Collie 0.40.0's runner, signed", status: "running" },
      ]);
      expect(yield* fs.readFile(`${home}/.cache/collie/runners/collie-0.40.0`)).toEqual(bytes);
    }),
  ));

const ONBOARDED = `#!/bin/sh
echo '{"event":"start","step":"system","title":"Checking for git, curl and openssl"}'
echo '{"event":"result","step":"system","status":"done"}'
echo '{"ok":true,"data":{"ready":true,"steps":[]}}'
`;

test("a finished onboarding offers help writing the Standing direction while it is empty, and not once it is set", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const home = `${dir}/home`;
      yield* fs.makeDirectory(home);
      const key = pair();
      const bytes = new TextEncoder().encode(ONBOARDED);
      const platform = platformOf(Str.trim(yield* Effect.promise(() => Bun.$`uname -sm`.text())))!;
      const served = yield* releases({
        [`/0.40.0/collie-${platform}`]: bytes,
        [`/0.40.0/collie-${platform}.sig`]: signRelease(bytes, key.privateKey),
      });
      const onboarded = yield* onboardThrough(
        { ...localRoute([], "pc"), sh: localSh(home) },
        { version: "0.40.0", releases: served.base, runners: `${dir}/runners`, key: key.publicKey },
        () => Effect.void,
      );
      expect(onboarded.ready).toBe(true);
      const offeredAfter = (direction?: { readonly text: string; readonly at: string }) =>
        Effect.gen(function* () {
          const offer = yield* setupOffer({
            facts: () => ({ direction, version: "0.40.0", settings: {} }),
            save: () => Effect.void,
          });
          yield* offer.onboarded(onboarded);
          return yield* SubscriptionRef.get(offer.offered);
        });
      expect(yield* offeredAfter()).toBe(true);
      expect(
        yield* offeredAfter({ text: "Offer the merge request.", at: "2026-11-01T09:00:00.000Z" }),
      ).toBe(false);
    }),
  ));

test("a runner that does not verify is never put on the Machine, and onboarding says why", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const home = `${dir}/home`;
      yield* fs.makeDirectory(home);
      const uname = Str.trim(yield* Effect.promise(() => Bun.$`uname -sm`.text()));
      const served = yield* releases({
        [`/0.40.0/collie-${platformOf(uname)}`]: new TextEncoder().encode(ONBOARD),
      });
      const last = yield* onboardThrough(
        { ...localRoute([], "pc"), sh: localSh(home) },
        {
          version: "0.40.0",
          releases: served.base,
          runners: `${dir}/runners`,
          key: pair().publicKey,
        },
        () => Effect.void,
      );
      expect(last.ready).toBe(false);
      expect(Arr.map(last.steps, ({ step, status }) => [step, status])).toEqual([
        ["runner", "failed"],
      ]);
      expect(last.steps[0]!.detail).toContain("unsigned");
      expect(yield* fs.exists(`${home}/.cache/collie/runners`)).toBe(false);
    }),
  ));

const BINARY = new Uint8Array([
  ...new TextEncoder().encode(`${ONBOARDED}# `),
  0xff,
  0xfe,
  0x80,
  0xc3,
  0x28,
  0x0a,
]);

const paired: (
  home: string,
  sh?: ShellRoute["sh"],
) => ShellRoute & { readonly carried: Array<Uint8Array> } = (home, sh = localSh(home)) => {
  const carried: Array<Uint8Array> = [];
  return {
    ...localRoute([], "vm-mk"),
    sh,
    carried,
    execute: (script, stdin) =>
      Effect.flatMap(localSh(home)(script), (command) => {
        if (stdin !== undefined) {
          carried.push(stdin);
        }
        return ranWith(command, stdin && new TextEncoder().encode(new TextDecoder().decode(stdin)));
      }),
  };
};

const servedRunner = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const key = pair();
    const platform = platformOf(Str.trim(yield* Effect.promise(() => Bun.$`uname -sm`.text())))!;
    const served = yield* releases({
      [`/0.40.0/collie-${platform}`]: bytes,
      [`/0.40.0/collie-${platform}.sig`]: signRelease(bytes, key.privateKey),
    });
    return { releases: served.base, key: key.publicKey };
  });

test("a paired Machine's runner rides its SSH command, not its link, and arrives byte for byte", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const home = `${dir}/home`;
      yield* fs.makeDirectory(home);
      const route = paired(home);
      const onboarded = yield* onboardThrough(
        route,
        { version: "0.40.0", runners: `${dir}/runners`, ...(yield* servedRunner(BINARY)) },
        () => Effect.void,
      );
      expect(onboarded.steps[0]).toMatchObject({ step: "runner", status: "done" });
      expect(onboarded.ready).toBe(true);
      expect(yield* fs.readFile(`${home}/.cache/collie/runners/collie-0.40.0`)).toEqual(BINARY);
      expect(route.carried).toEqual([]);
    }),
  ));

test("a runner cut short on its way is refused, and nothing of it is left on the Machine", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const home = `${dir}/home`;
      yield* fs.makeDirectory(home);
      const route = paired(home, (script) =>
        Effect.succeed([
          "/bin/sh",
          "-c",
          `head -c 64 | env HOME='${home}' /bin/sh -c "$0"`,
          script,
        ]),
      );
      const last = yield* onboardThrough(
        route,
        { version: "0.40.0", runners: `${dir}/runners`, ...(yield* servedRunner(BINARY)) },
        () => Effect.void,
      );
      expect(last.steps).toEqual([
        {
          step: "runner",
          title: "Collie 0.40.0's runner, signed",
          status: "failed",
          detail: "the runner changed on its way to vm-mk",
        },
      ]);
      expect(yield* fs.readDirectory(`${home}/.cache/collie/runners`)).toEqual([]);
      expect(route.carried).toEqual([]);
    }),
  ));

test("an SSH connection that fails while the runner is on its way is said in its own words", () =>
  run(
    Effect.gen(function* () {
      const dir = yield* scratch;
      const home = `${dir}/home`;
      yield* (yield* FileSystem.FileSystem).makeDirectory(home);
      const route = paired(home, () =>
        Effect.succeed([
          "/bin/sh",
          "-c",
          "head -c 64 >/dev/null; echo 'Connection to vm-mk closed by remote host.' >&2; exit 255",
        ]),
      );
      const last = yield* onboardThrough(
        route,
        { version: "0.40.0", runners: `${dir}/runners`, ...(yield* servedRunner(BINARY)) },
        () => Effect.void,
      );
      expect(last.ready).toBe(false);
      expect(last.steps).toEqual([
        {
          step: "runner",
          title: "Collie 0.40.0's runner, signed",
          status: "failed",
          detail: "Connection to vm-mk closed by remote host.",
        },
      ]);
      expect(route.carried).toEqual([]);
    }),
  ));

const localSh = (home: string) => (script: string) =>
  Effect.succeed(["/usr/bin/env", `HOME=${home}`, "/bin/sh", "-c", script]);

const snapshot: (installation: string) => BoardSnapshot = (installation) => ({
  _tag: "Snapshot",
  installation,
  build: "0.31.0",
  protocol: 1,
  herds: [],
  tasks: [],
  seq: 0,
});
interface Fake {
  readonly board: Stream.Stream<BoardMessage, { readonly message: string }>;
}
const until = (what: () => boolean) =>
  Effect.suspend(() => (what() ? Effect.void : Effect.fail("not yet"))).pipe(
    Effect.retry({ schedule: Schedule.spaced("5 millis"), times: 2000 }),
  );

test("a route added while Desktop runs shows its Machine, one removed stops, and a woken one tries again at once", () =>
  run(
    Effect.gen(function* () {
      const told: Array<string> = [];
      const closed: Array<string> = [];
      let installed = false;
      const route = (name: string) => ({
        machine: { profile: `p-${name}`, name, target: `mk@${name}` },
        open: () =>
          installed || name !== "bare"
            ? Effect.acquireRelease(
                Effect.succeed<Fake>({
                  board: Stream.suspend(() =>
                    Stream.make(snapshot(name)).pipe(Stream.concat(Stream.never)),
                  ),
                }),
                () => Effect.sync(() => closed.push(name)),
              )
            : Effect.fail({ state: "no-collie" as const, reason: "collie: not found" }),
        collie: () => Effect.die("not asked"),
      });
      const changes = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      const later = yield* Deferred.make<void>();
      yield* flockStream(
        [route("pc"), route("bare")],
        new Map(),
        "0.31.0",
        Stream.fromEffect(Deferred.await(changes)).pipe(
          Stream.flatMap(() =>
            Stream.make(
              { _tag: "Add", route: route("vm") } as const,
              { _tag: "Remove", profile: "p-pc", done: removed } as const,
            ),
          ),
          Stream.concat(
            Stream.fromEffect(Deferred.await(later)).pipe(
              Stream.map(() => ({ _tag: "Wake", profile: "p-bare" }) as const),
            ),
          ),
        ),
      ).pipe(
        Stream.runForEach((item: FlockItem) =>
          Effect.sync(() =>
            told.push(
              "machine" in item
                ? `${item.machine.name} ${"_tag" in item ? item._tag : item.message._tag}`
                : item._tag,
            ),
          ),
        ),
        Effect.forkScoped,
      );
      yield* until(() => told.includes("pc Snapshot") && told.includes("bare Lost"));
      yield* Deferred.succeed(changes, undefined);
      yield* Deferred.await(removed);
      yield* until(() => told.includes("vm Snapshot"));
      expect(Arr.filter(told, (one) => pipe_(one, Str.startsWith("pc ")))).toEqual([
        "pc Snapshot",
        "pc Removed",
      ]);
      expect(closed).toEqual(["pc"]);
      yield* until(() => Arr.filter(told, (one) => one === "bare Lost").length === 2);
      installed = true;
      const woken = yield* Clock.currentTimeMillis;
      yield* Deferred.succeed(later, undefined);
      yield* until(() => told.includes("bare Snapshot"));
      expect((yield* Clock.currentTimeMillis) - woken).toBeLessThan(1000);
      expect(closed).toEqual(["pc"]);
    }),
  ));

test.each([
  ["first", "0 millis"],
  ["second", "200 millis"],
] as const)(
  "removing the route that showed a Machine reached two ways, its board %s, shows it through the other",
  (_, slower) =>
    run(
      Effect.gen(function* () {
        const told: Array<string> = [];
        const route = (name: string) => ({
          machine: { profile: `p-${name}`, name, target: `mk@${name}` },
          open: () =>
            Effect.succeed<Fake>({
              board: Stream.suspend(() =>
                Stream.fromEffect(
                  Effect.as(Effect.sleep(name === "a" ? slower : "0 millis"), snapshot("pc")),
                ).pipe(Stream.concat(Stream.never)),
              ),
            }),
          collie: () => Effect.die("not asked"),
        });
        const remove = yield* Deferred.make<void>();
        const removed = yield* Deferred.make<void>();
        yield* flockStream(
          [route("a"), route("b")],
          new Map(),
          "0.31.0",
          Stream.fromEffect(Deferred.await(remove)).pipe(
            Stream.map(() => ({ _tag: "Remove", profile: "p-a", done: removed }) as const),
          ),
        ).pipe(
          Stream.runForEach((item: FlockItem) =>
            Effect.sync(() =>
              told.push(
                "machine" in item
                  ? `${item.machine.name} ${"_tag" in item ? item._tag : item.message._tag}`
                  : item._tag,
              ),
            ),
          ),
          Effect.forkScoped,
        );
        yield* until(
          () =>
            told.includes("a Snapshot") &&
            Arr.some(told, (one) => pipe_(one, Str.startsWith("b "))),
        );
        yield* Deferred.succeed(remove, undefined);
        yield* Deferred.await(removed);
        yield* until(
          () =>
            told.includes("a Removed") &&
            told.lastIndexOf("b Snapshot") > told.indexOf("a Removed"),
        );
      }),
    ),
);

test("a removed Machine leaves the board, its routes and what onboarding left of it", () => {
  const machine = { profile: "p-vm", name: "vm", target: "mk@vm" };
  const run: OnboardRun = {
    steps: [{ step: "system", title: "System", status: "needs_root", command: "sudo x" }],

    ready: false,
    reason: null,
    at: 1,
  };
  const items: Array<FlockItem> = [
    { _tag: "Routed", machine: { profile: "local", name: "pc" } },
    { _tag: "Routed", machine },
    { machine: { ...machine, installation: "vm-1" }, message: snapshot("vm-1") },
    { _tag: "Onboarding", job: "j-1", machine, run },
  ];
  const before = Arr.reduce(items, EMPTY_FLOCK, applyItem);
  expect(machineRows(before)).toEqual([
    {
      profile: "local",
      name: "pc",
      target: null,
      route: null,
      state: "connecting",
      onboarded: null,
      build: null,
      development: null,
      settings: null,
      definitions: null,
      credentials: {},
      reason: null,
      transport: null,
      transportReason: null,
    },
    {
      profile: "p-vm",
      name: "vm",
      target: "mk@vm",
      route: null,
      state: "live",
      onboarded: run,
      build: "0.31.0",
      development: null,
      settings: null,
      definitions: null,
      credentials: {},
      reason: null,
      transport: null,
      transportReason: null,
    },
  ]);
  const after = applyItem(before, { _tag: "Removed", machine });
  expect(after.machines.size).toBe(0);
  expect(Arr.map(machineRows(after), ({ profile }) => profile)).toEqual(["local"]);
});

test("a Machine's row says what doctor finds of it, over what its last onboarding said", () =>
  run(
    Effect.gen(function* () {
      const machine = { profile: "p-vm", name: "vm", target: "mk@vm" };
      const envelope = {
        ok: false,
        error: {
          code: "operation_failed",
          message: "1 of 2 checks failed.",
          details: {
            ready: false,
            checks: [
              { name: "herdr", ok: true, detail: "0.9.0", fix: "" },
              {
                name: "claude login",
                ok: false,
                detail: "not logged in",
                fix: "claude auth login",
              },
            ],
          },
        },
      };
      const route = {
        collie: (args: ReadonlyArray<string>) =>
          Arr.join(args, " ") === "--json doctor"
            ? Effect.succeed({ out: `${stringifyJson(envelope)}\n`, err: "", code: 1 })
            : Effect.die(`asked ${Arr.join(args, " ")}`),
      };
      const doctored = Option.getOrThrow(yield* doctorOn(route));
      expect(doctored.ready).toBe(false);
      expect(doctored.steps).toEqual([
        {
          step: "claude-login",
          title: "claude login",
          status: "failed",
          detail: "not logged in",
          command: "claude auth login",
        },
      ]);
      const onboarded: OnboardRun = { steps: [], ready: true, reason: null, at: 1 };
      const items: Array<FlockItem> = [
        { _tag: "Routed", machine },
        { _tag: "Onboarding", job: "j-1", machine, run: onboarded },
        { _tag: "Doctored", machine, run: doctored },
      ];
      expect(machineRows(Arr.reduce(items, EMPTY_FLOCK, applyItem))[0]!.onboarded).toEqual(
        doctored,
      );
      const silent = { collie: () => Effect.fail("collie: not found") };
      expect(Option.isNone(yield* doctorOn(silent))).toBe(true);
    }),
  ));

test("Helle and the Linear MCP count toward onboarded though doctor passes them, unless onboarding skipped them", () =>
  run(
    Effect.gen(function* () {
      const machine = { profile: "p-vm", name: "vm", target: "mk@vm" };
      const said = (checks: ReadonlyArray<object>) => ({
        collie: () =>
          Effect.succeed({
            out: stringifyJson({ ok: true, data: { ready: true, checks } }),
            err: "",
            code: 0,
          }),
      });
      const absent = [
        { name: "herdr", ok: true, detail: "0.9.0", fix: "" },
        { name: "helle", ok: true, detail: "no credentials", fix: "give Helle's credentials" },
        { name: "linear mcp", ok: true, detail: "logged in", fix: "" },
      ];
      const doctored = Option.getOrThrow(yield* doctorOn(said(absent)));
      expect(Arr.map(doctored.steps, ({ step, status }) => [step, status])).toEqual([
        ["helle", "needs_human"],
      ]);
      const onboarding = (status: OnboardStep["status"]) => ({
        steps: [{ step: "helle", title: "Helle's credentials", status }],

        ready: status === "skipped",
        reason: null,
        at: 0,
      });
      const row = (run: OnboardRun) => {
        const items: Array<FlockItem> = [
          { _tag: "Routed", machine },
          { _tag: "Onboarding", job: "j-1", machine, run },
          { _tag: "Doctored", machine, run: doctored },
        ];
        return machineRows(Arr.reduce(items, EMPTY_FLOCK, applyItem))[0]!.onboarded!;
      };
      expect(row(onboarding("needs_human")).ready).toBe(false);
      expect(row(onboarding("skipped")).ready).toBe(true);
      const working = Arr.map(absent, (check) =>
        check.name === "helle" ? { ...check, detail: "as mk", fix: "" } : check,
      );
      expect(Option.getOrThrow(yield* doctorOn(said(working))).ready).toBe(true);
    }),
  ));

test("a Linear login onboarding left unfinished keeps the row short, though doctor finds the server", () =>
  run(
    Effect.gen(function* () {
      const machine = { profile: "p-vm", name: "vm", target: "mk@vm" };
      const checks = [
        { name: "helle", ok: true, detail: "as mk", fix: "" },
        { name: "linear mcp", ok: true, detail: '"linear-server"', fix: "" },
      ];
      const doctored = Option.getOrThrow(
        yield* doctorOn({
          collie: () =>
            Effect.succeed({
              out: stringifyJson({ ok: true, data: { checks } }),
              err: "",
              code: 0,
            }),
        }),
      );
      const row = (status: OnboardStep["status"]) => {
        const run: OnboardRun = {
          steps: [{ step: "linear", title: "The Linear MCP", status }],

          ready: status === "skipped",
          reason: null,
          at: 0,
        };
        const items: Array<FlockItem> = [
          { _tag: "Routed", machine },
          { _tag: "Onboarding", job: "j-1", machine, run },
          { _tag: "Doctored", machine, run: doctored },
        ];
        return machineRows(Arr.reduce(items, EMPTY_FLOCK, applyItem))[0]!.onboarded!;
      };
      const failed = row("failed");
      expect(failed.ready).toBe(false);
      expect(Arr.map(failed.steps, ({ step, status }) => [step, status])).toEqual([
        ["linear", "failed"],
      ]);
      expect(row("skipped").ready).toBe(true);
      expect(row("done").ready).toBe(true);
    }),
  ));

test("a failing gh check is a failed step with its fix, as a failing glab check is", () =>
  run(
    Effect.gen(function* () {
      const checks = [
        {
          name: "glab",
          ok: false,
          detail: "installed, but not logged in to gitlab.example.com",
          fix: "glab auth login --hostname gitlab.example.com",
        },
        {
          name: "gh",
          ok: false,
          detail: "installed, but not logged in to github.com (used by 1 checkout)",
          fix: "gh auth login --hostname github.com",
        },
      ];
      const envelope = {
        ok: false,
        error: { code: "operation_failed", message: "", details: { checks } },
      };
      const route = {
        collie: () => Effect.succeed({ out: stringifyJson(envelope), err: "", code: 1 }),
      };
      expect(Option.getOrThrow(yield* doctorOn(route)).steps).toEqual(
        Arr.map(checks, ({ name, detail, fix }) => ({
          step: name,
          title: name,
          status: "failed",
          detail,
          command: fix,
        })),
      );
    }),
  ));

test("Add Machine suggests the SSH config's hosts that name one computer and are not Machines yet", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* scratch;
      yield* fs.makeDirectory(`${home}/.ssh`);
      yield* fs.writeFileString(
        `${home}/.ssh/config`,
        "Host vm-new\n  User mk\nHost *.example\n  User ci\nhost vm-mk\n  HostName vm-mk.example\n",
      );
      expect(yield* sshHosts(home, ["vm-mk"])).toEqual(["vm-new"]);
    }),
  ));

const standIn = (dir: string, name: string, body: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs
      .writeFileString(`${dir}/${name}`, `#!/bin/sh\n${body}\n`)
      .pipe(Effect.andThen(fs.chmod(`${dir}/${name}`, 0o755)), Effect.as(`${dir}/${name}`)),
  );

const testing = (collieSays: string, within: Duration.Input = "10 seconds") =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const collie = yield* standIn(dir, "collie", pipe_(collieSays, Str.replaceAll("$DIR", dir)));
    const ssh = yield* standIn(dir, "ssh", "echo 'Linux x86_64'");
    const told: Array<OnboardRun> = [];
    const added: Array<OnboardRun> = [];
    const tested = yield* addedOnceTested(
      { collie: [collie], label: "vm-new", target: "mk@vm-new", ssh, within },
      (run) =>
        Effect.sync(() => {
          told.push(run);
          if (Arr.some(run.steps, ({ status }) => status === "needs_human")) {
            void Bun.write(`${dir}/approved`, "");
          }
        }),
      (run) => Effect.sync(() => void added.push(run)),
    );
    return { tested, told, added };
  });

test("a Machine ssh cannot reach is said at that step, and nothing is added or routed", () =>
  run(
    Effect.gen(function* () {
      const { tested, added } = yield* testing(
        `echo '{"ok":false,"error":{"message":"ssh: connect to host vm-new port 22: Connection refused"}}'\nexit 1`,
      );
      expect(tested.steps).toEqual([
        {
          step: "reach",
          title: "Reach it over SSH",
          status: "failed",
          detail: "ssh: connect to host vm-new port 22: Connection refused",
        },
      ]);
      expect(tested.ready).toBe(false);
      expect(added).toEqual([]);
    }),
  ));

test("the reach test waits on an SSO login and says so, then adds the Machine over its shared connection", () =>
  run(
    Effect.gen(function* () {
      const { tested, told, added } = yield* testing(
        `echo 'Waiting for SSO login: approve vm-new at https://sso.example/x' >&2
while [ ! -e "$DIR/approved" ]; do sleep 0.05; done
echo '{"ok":true,"data":{"path":"$DIR/socket"}}'`,
      );
      expect(
        Arr.some(told, ({ steps }) =>
          Arr.some(
            steps,
            ({ step, status, detail }) =>
              step === "reach" &&
              status === "needs_human" &&
              detail === "Waiting for SSO login: approve vm-new at https://sso.example/x",
          ),
        ),
      ).toBe(true);
      expect(
        Arr.map(tested.steps, ({ step, status, detail }) => ({ step, status, detail })),
      ).toEqual([
        { step: "reach", status: "done", detail: "its shared SSH connection is open" },
        { step: "platform", status: "done", detail: "linux-x64" },
      ]);
      expect(added).toEqual([tested]);
    }),
  ));

test("a Machine behind an expired kssh key asks for a kssh login instead of failing", () =>
  run(
    Effect.gen(function* () {
      const { tested, added } = yield* testing(
        `echo '{"ok":false,"error":{"message":"kssh: no valid key; run '"'"'kssh login'"'"' first"}}'\nexit 1`,
      );
      expect(tested.steps).toEqual([
        {
          step: "reach",
          title: "Reach it over SSH",
          status: "needs_human",
          detail: "Log in to reach vm-new: kssh: no valid key; run 'kssh login' first",
          command: "kssh login",
        },
      ]);
      expect(added).toEqual([]);
    }),
  ));

test("a reach test that hears nothing is stopped at its bound", () =>
  run(
    Effect.gen(function* () {
      const { tested, added } = yield* testing("exec sleep 30", "300 millis");
      expect(tested.steps).toEqual([
        {
          step: "reach",
          title: "Reach it over SSH",
          status: "failed",
          detail: "ssh did not answer within 300ms",
        },
      ]);
      expect(added).toEqual([]);
    }),
  ));

const keepSignedRunner = (dir: string, version: string, platform: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const key = pair();
    const asset = `collie-${platform}`;
    const runnerDir = `${dir}/${version}`;
    yield* fs.makeDirectory(runnerDir, { recursive: true });
    yield* fs.writeFile(`${runnerDir}/${asset}`, bytes);
    yield* fs.writeFileString(`${runnerDir}/${asset}.sig`, signRelease(bytes, key.privateKey));
    return key.publicKey;
  });

test("onboardThrough quotes metacharacter Machine names and versions in emitted remote scripts without breaking $HOME expansion", () =>
  run(
    Effect.gen(function* () {
      const dir = yield* scratch;
      const bytes = new TextEncoder().encode(ONBOARDED);
      const cases = [
        {
          version: "0.40.0$(id)",
          quotedVersion: "'0.40.0$(id)'",
          machine: "vm$(id)",
          quotedError: "'the runner changed on its way to vm$(id)'",
        },
        {
          version: "0.40.0`id`",
          quotedVersion: "'0.40.0`id`'",
          machine: "vm`id`",
          quotedError: "'the runner changed on its way to vm`id`'",
        },
        {
          version: '0.40.0"; rm -rf / #',
          quotedVersion: `'0.40.0"; rm -rf / #'`,
          machine: 'vm"; rm -rf / #',
          quotedError: `'the runner changed on its way to vm"; rm -rf / #'`,
        },
        {
          version: "0.40.0's box",
          quotedVersion: String.raw`'0.40.0'\''s box'`,
          machine: "vm's box",
          quotedError: String.raw`'the runner changed on its way to vm'\''s box'`,
        },
      ] as const;

      for (const one of cases) {
        const runners = `${dir}/runners-${cases.indexOf(one)}`;
        const key = yield* keepSignedRunner(runners, one.version, "linux-x64", bytes);
        const scripts: Array<string> = [];
        const route: ShellRoute = {
          ...localRoute([], one.machine),
          sh: (script) => {
            scripts.push(script);
            if (script === "uname -sm") {
              return Effect.succeed(["/bin/sh", "-c", "echo 'Linux x86_64'"]);
            }
            if (pipe_(script, Str.startsWith("exec "))) {
              return Effect.succeed(["/bin/sh", "-c", `echo '{"ok":true}'`]);
            }
            return Effect.succeed(["/bin/sh", "-c", "exit 0"]);
          },
        };
        const last = yield* onboardThrough(
          route,
          { version: one.version, releases: "http://127.0.0.1:1", runners, key },
          () => Effect.void,
        );
        expect(last.ready).toBe(true);
        const expectedPath = `"$HOME/.cache/collie/runners/collie-"${one.quotedVersion}`;
        const [, checkScript, uploadScript, execScript] = scripts;
        expect(checkScript).toContain(`< ${expectedPath} 2>/dev/null`);
        expect(uploadScript).toContain(`f=${expectedPath};`);
        expect(uploadScript).toContain(`${one.quotedError} >&2;`);
        expect(execScript).toBe(`exec ${expectedPath} --json onboard --to ${one.quotedVersion}`);
      }
    }),
  ));

test("onboardThrough executes safely against /bin/sh with metacharacter version and Machine name payloads", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const home = `${dir}/home`;
      const pwned = `${dir}/pwned`;
      yield* fs.makeDirectory(home);
      const platform = platformOf(Str.trim(yield* Effect.promise(() => Bun.$`uname -sm`.text())))!;
      const version = `0.40.0 $(touch $PWN) \`touch $PWN\` 'q' "; touch $PWN #`;
      const machine = `vm $(touch $PWN) \`touch $PWN\` 'q' "; touch $PWN #`;
      const bytes = new TextEncoder().encode(ONBOARDED);
      const runners = `${dir}/runners`;
      const key = yield* keepSignedRunner(runners, version, platform, bytes);
      const envSh = (script: string) =>
        Effect.succeed(["/usr/bin/env", `HOME=${home}`, `PWN=${pwned}`, "/bin/sh", "-c", script]);

      const onboarded = yield* onboardThrough(
        { ...localRoute([], machine), sh: envSh },
        { version, releases: "http://127.0.0.1:1", runners, key },
        () => Effect.void,
      );
      expect(onboarded.ready).toBe(true);
      expect(yield* fs.readFile(`${home}/.cache/collie/runners/collie-${version}`)).toEqual(bytes);
      expect(yield* fs.exists(pwned)).toBe(false);

      const home2 = `${dir}/home2`;
      yield* fs.makeDirectory(home2);
      const truncated = yield* onboardThrough(
        {
          ...localRoute([], machine),
          sh: (script) =>
            Effect.succeed([
              "/bin/sh",
              "-c",
              `head -c 16 | /usr/bin/env HOME='${home2}' PWN='${pwned}' /bin/sh -c "$0"`,
              script,
            ]),
          execute: (script, stdin) =>
            Effect.flatMap(
              Effect.succeed([
                "/usr/bin/env",
                `HOME=${home2}`,
                `PWN=${pwned}`,
                "/bin/sh",
                "-c",
                script,
              ]),
              (command) => ranWith(command, stdin),
            ),
        },
        { version, releases: "http://127.0.0.1:1", runners, key },
        () => Effect.void,
      );
      expect(truncated.ready).toBe(false);
      expect(truncated.steps[0]).toMatchObject({
        step: "runner",
        status: "failed",
        detail: `the runner changed on its way to ${machine}`,
      });
      expect(yield* fs.exists(pwned)).toBe(false);
    }),
  ));

test("place quotes metacharacter checksums in emitted remote scripts and refuses injected payloads against /bin/sh", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* scratch;
      const home = `${dir}/home`;
      const pwned = `${dir}/pwned-sha`;
      yield* fs.makeDirectory(home);
      const bytes = new TextEncoder().encode("#!/bin/sh\necho hi\n");
      const cases = [
        { sha256: "$(id)", quoted: "'$(id)'" },
        { sha256: "`id`", quoted: "'`id`'" },
        { sha256: '"; rm -rf / #', quoted: `'"; rm -rf / #'` },
        { sha256: "a'b", quoted: String.raw`'a'\''b'` },
      ] as const;

      for (const one of cases) {
        const scripts: Array<string> = [];
        const route: ShellRoute = {
          ...localRoute([], "vm-mk"),
          sh: (script) => {
            scripts.push(script);
            return Effect.succeed(["/bin/sh", "-c", "exit 0"]);
          },
        };
        yield* place(route, "0.40.0", { bytes, sha256: one.sha256 });
        const [, uploadScript] = scripts;
        expect(uploadScript).toContain(`| cut -c1-64)" = ${one.quoted} ]`);
      }

      const envSh = (script: string) =>
        Effect.succeed(["/usr/bin/env", `HOME=${home}`, `PWN=${pwned}`, "/bin/sh", "-c", script]);
      const maliciousSha = `$(touch $PWN) \`touch $PWN\` 'q' "; touch $PWN #`;
      const failed = yield* place({ ...localRoute([], "vm-mk"), sh: envSh }, "0.40.0", {
        bytes,
        sha256: maliciousSha,
      }).pipe(Effect.flip);
      expect(failed).toBe("the runner changed on its way to vm-mk");
      expect(yield* fs.exists(pwned)).toBe(false);
    }),
  ));
