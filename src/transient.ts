import { Schedule } from "effect";

export const TRANSIENT = Schedule.min([
  Schedule.exponential("5 seconds"),
  Schedule.spaced("5 minutes"),
]).pipe(Schedule.upTo({ duration: "1 hour" }));
