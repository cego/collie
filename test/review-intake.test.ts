import { expect, test } from "bun:test";
import { intakeOwner } from "../src/review-requests";

const live = (name: string) => ({ name, state: "live" as const });

test("the named Machine takes review requests, matched by its first name label", () => {
  expect(intakeOwner("VM-MK", "mk-laptop", [live("vm-mk.cegohost.dk")])).toEqual({
    name: "vm-mk.cegohost.dk",
    here: false,
    live: true,
  });
  expect(intakeOwner("vm-mk", "vm-mk.cegohost.dk", [live("mk-laptop")]).here).toBe(true);
});

test("with no Machine named, or one nobody is paired with, the first by name takes them, away or not", () => {
  const away = { name: "alpha", state: "away" as const };
  expect(intakeOwner("", "zulu", [live("mike"), away])).toEqual({
    name: "alpha",
    here: false,
    live: false,
  });
  expect(intakeOwner("gone", "zulu", [live("mike"), away]).name).toBe("alpha");
  expect(intakeOwner("", "bravo", [live("mike")]).here).toBe(true);
});
