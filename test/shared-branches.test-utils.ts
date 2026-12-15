import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect } from "bun:test";
import { Effect, FileSystem } from "effect";
import type { Schema } from "effect";
import { writeConfigValue } from "../src/config";
import { frontDoor, socketOf } from "../src/host";
import { exec } from "./support/command";
import { collie } from "./support/world";
import type { World } from "./support/world";

export const REMOTE = "https://github.com/cego/shop.git";

export const git = Effect.fn("test.git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const ran = yield* exec(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    {
      cwd,
    },
  );
  if (ran.exitCode !== 0) {
    return yield* Effect.die(new Error(`git ${Arr.join(args, " ")} failed: ${ran.stderr}`));
  }
  return Str.trim(ran.stdout);
});

export const commit = Effect.fn("test.commit")(function* (
  cwd: string,
  file: string,
  text: string,
  subject: string,
) {
  yield* (yield* FileSystem.FileSystem).writeFileString(`${cwd}/${file}`, text);
  yield* git(cwd, "add", file);
  yield* git(cwd, "commit", "-q", "-m", subject);
  return yield* git(cwd, "rev-parse", "HEAD");
});

// WARNING: the checkout's origin names github.com/cego/shop, and insteadOf sends its fetches and pushes to a bare repository here.
export const shop = Effect.fn("test.shop")(function* (world: World) {
  const fs = yield* FileSystem.FileSystem;
  const root = `${world.home}/work`;
  const origin = `${world.home}/origin.git`;
  const checkout = `${root}/cego/shop`;
  const upstream = `${world.home}/upstream`;
  yield* writeConfigValue(world.config, "projects.root", root);
  yield* fs.writeFileString(`${world.home}/.gitconfig`, "[user]\n\tuseConfigOnly = true\n");
  yield* fs.makeDirectory(origin, { recursive: true });
  yield* git(origin, "init", "-q", "--bare", "-b", "master");
  yield* fs.makeDirectory(checkout, { recursive: true });
  yield* git(checkout, "init", "-q", "-b", "master");
  // WARNING: Collie commits a shared branch's merges as the host's own git user, as its builder does; CI has none.
  yield* git(checkout, "config", "user.name", "Test");
  yield* git(checkout, "config", "user.email", "test@example.com");
  yield* git(checkout, "remote", "add", "origin", REMOTE);
  yield* git(checkout, "config", `url.${origin}.insteadOf`, REMOTE);
  yield* commit(checkout, "app.txt", "shop\n", "Start the shop");
  yield* git(checkout, "push", "-q", "origin", "master");
  yield* git(world.home, "clone", "-q", origin, upstream);
  return { checkout, origin, upstream };
});

export type Door = Effect.Success<ReturnType<typeof frontDoor>>;
export const doorAs = Effect.fn("test.doorAs")(function* (
  world: World,
  declaration?: Parameters<Door["declare"]>[0],
  env?: Readonly<Record<string, string>>,
) {
  yield* collie(world, ["board"], env);
  const door = yield* frontDoor(socketOf(world.state));
  if (declaration !== undefined) {
    yield* door.declare(declaration).pipe(Effect.orDie);
  }
  return door;
});
export const acted = (door: Door, action: Schema.Json, request: string) =>
  door.act({ actions: [action], request }).pipe(
    Effect.map(([one]) => one),
    Effect.orDie,
  );
export const created = Effect.fn("test.created")(function* (
  door: Door,
  name: string,
  repository?: string,
) {
  const made = yield* acted(
    door,
    repository === undefined
      ? { kind: "project_create", name }
      : { kind: "project_create", name, repository },
    `create-${name}`,
  );
  expect(made?.state).toBe("applied");
  return made?.project ?? "";
});
