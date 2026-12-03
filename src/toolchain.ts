import manifest from "../package.json";

export const TOOLCHAIN = {
  effect: manifest.dependencies.effect,
  typescript: "^7.0.2",
} as const;
