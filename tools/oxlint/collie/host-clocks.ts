export const syncerModules = [
  "src/syncers/**",
  "src/peers.ts",
  "src/ci-job.ts",
  "src/forge/**",
  "src/helle.ts",
];

export const callerModules = ["src/commands/**"];

export const hostClockOverrides = [
  { files: ["src/**"], rules: { "collie/no-host-clock": "error" } },
  { files: [...syncerModules, ...callerModules], rules: { "collie/no-host-clock": "off" } },
];
