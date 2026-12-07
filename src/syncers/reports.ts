import { Duration } from "effect";
import { lookAgainAfter } from "./rounds";

export const closeAgainAfter = (failures: number) =>
  lookAgainAfter(Duration.millis(Math.min(1000 * 2 ** (failures - 1), 5 * 60_000)));
