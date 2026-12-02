import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Effect } from "effect";
import { CHILD_CWD, childEnv } from "./login-env";

// WARNING: kssh proxy opens a browser tab per ssh without a key, and Desktop retries a lost Machine.
export const NO_BROWSER = { KSSH_NO_BROWSER: "true" } as const;

// WARNING: matches what `kssh proxy --no-browser` prints when the agent holds no valid key.
const NEEDS_LOGIN = /run 'kssh login'/;

export const needsKsshLogin = (said: string) => NEEDS_LOGIN.test(said);

const tail = (text: string) => Str.split(Str.trim(text), "\n").at(-1) ?? "";

// WARNING: runs on this computer with Desktop's ssh agent, the one its Machines' ssh uses.
export const ksshLogin = (command: ReadonlyArray<string> = ["kssh", "login"]) =>
  Effect.gen(function* () {
    const shown = Arr.join(command, " ");
    const child = yield* Effect.try({
      try: () =>
        Bun.spawn([...command], {
          env: childEnv(),
          cwd: CHILD_CWD,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      catch: () => `${shown} could not be run; is kssh installed?`,
    });
    const [said, code] = yield* Effect.promise(() =>
      Promise.all([new Response(child.stderr).text(), child.exited]),
    );
    if (code === 0) {
      return "Logged in with kssh";
    }
    const last = tail(said);
    return yield* Effect.fail(`${shown} exited ${code}${last === "" ? "" : `: ${last}`}`);
  });
