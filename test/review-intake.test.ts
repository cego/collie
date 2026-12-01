import { expect, test } from "bun:test";
import { intakeOwner } from "../src/review-requests";

const peer = (installation: string, name: string, state: "live" | "away" = "live") => ({
  installation,
  name,
  state,
  since: null,
});

test("the named Machine takes review requests by its own host name, whatever its peers call it", () => {
  const laptop = { installation: "b", host: "mk-laptop" };
  const vm = { installation: "a", host: "vm-mk.cegohost.dk" };
  expect(intakeOwner("VM-MK", laptop, [peer("a", "vm")]).here).toBe(false);
  expect(intakeOwner("vm-mk", vm, [peer("b", "laptop")]).here).toBe(true);
  expect(intakeOwner("vm-mk", laptop, [peer("a", "vm-mk")])).toEqual({
    here: false,
    owner: peer("a", "vm-mk"),
  });
});

test("with no Machine named, the lowest installation takes them on every Machine, away or not", () => {
  const alpha = { installation: "b", host: "alpha" };
  const zulu = { installation: "a", host: "zulu" };
  expect(intakeOwner("", alpha, [peer("a", "z", "away")])).toEqual({
    here: false,
    owner: peer("a", "z", "away"),
  });
  expect(intakeOwner("", zulu, [peer("b", "a")]).here).toBe(true);
});
