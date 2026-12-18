import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { epochMs } from "../../../src/time";
const formats = new Map<string | undefined, Intl.DateTimeFormat>();
const formatIn = (timeZone: string | undefined) => {
  let format = formats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formats.set(timeZone, format);
  }
  return format;
};
const dateParts = (ms: number, timeZone: string | undefined) =>
  Rec.fromEntries(
    Arr.map(formatIn(timeZone).formatToParts(ms), (part) => [part.type, part.value] as const),
  );

export const whenOf = (iso: string, now: number, timeZone?: string) => {
  const ms = epochMs(iso);
  if (Number.isNaN(ms)) {
    return iso;
  }
  const at = dateParts(ms, timeZone);
  const today = dateParts(now, timeZone);
  const time = `${at.hour}:${at.minute}`;
  if (at.year !== today.year) {
    return `${at.day} ${at.month} ${at.year}, ${time}`;
  }
  return at.month === today.month && at.day === today.day ? time : `${at.day} ${at.month}, ${time}`;
};
