import { TOOLCHAIN } from "../../src/toolchain";

// WARNING: Bun hardlinks installed files to its cache; detach a file before a fixture edits it.
export const testBunfig = `[install]
prefer = "offline"
`;

export const testPackages = new URL("../../.scratch/test-packages", import.meta.url).pathname;

// WARNING: every registry package a test installs; one left out is fetched inside that test's timeout, which a stalled registry outlasts.
export const testInstalls = `{
  "dependencies": {
    "effect": "${TOOLCHAIN.effect}",
    "effect-rc": "npm:effect@4.0.0-rc.117",
    "zod": "^3.0.0"
  },
  "devDependencies": { "typescript": "${TOOLCHAIN.typescript}" }
}
`;
