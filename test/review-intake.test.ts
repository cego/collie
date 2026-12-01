import { expect, test } from "bun:test";
import { intakeOwner } from "../src/review-requests";

const alpha = { installation: "z", host: "alpha.example" };
const zulu = { installation: "a", host: "Zulu" };
const east = { installation: "e", host: "vm.east.example" };
const west = { installation: "d", host: "vm.west.example" };

test("with no Machine named, or one no Machine is called, the first by host name takes review requests", () => {
  expect(intakeOwner("", [zulu, alpha])).toEqual(alpha);
  expect(intakeOwner("nobody", [alpha, zulu])).toEqual(alpha);
});

test("a named Machine is found by its host name or its first label, the full name first", () => {
  expect(intakeOwner("ZULU.cegohost.dk", [alpha, zulu])).toEqual(zulu);
  expect(intakeOwner("vm", [west, east, alpha])).toEqual(east);
  expect(intakeOwner("vm.west.example", [east, west])).toEqual(west);
});
