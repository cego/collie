// WARNING: Only a Developer ID with a complete set of notarization credentials is notarized, and signing runs after release metadata is written.
import { expect, test } from "bun:test";
import { macSigning } from "../desktop/scripts/mac-signing";

const ID = { COLLIE_DEVELOPER_ID: "Developer ID Application: CEGO (AB12C3D4E5)" };
const AD_HOC = { COLLIE_DEVELOPER_ID: "-" };
const APPLE_ID = {
  COLLIE_APPLEID: "release@cego.dk",
  COLLIE_APPLEIDPASS: "xxxx-xxxx-xxxx-xxxx",
  COLLIE_TEAMID: "AB12C3D4E5",
};
const API_KEY = {
  COLLIE_APPLEAPIKEY: "ABC123DEFG",
  COLLIE_APPLEAPIISSUER: "01234567-89ab-cdef-0123-456789abcdef",
  COLLIE_APPLEAPIKEYPATH: "/tmp/AuthKey.p8",
};

test.each<[string, Record<string, string>, { codesign: boolean; notarize: boolean }]>([
  ["no credentials", {}, { codesign: false, notarize: false }],
  ["ad hoc", AD_HOC, { codesign: true, notarize: false }],
  [
    "ad hoc with notarization credentials",
    { ...AD_HOC, ...APPLE_ID },
    { codesign: true, notarize: false },
  ],
  ["a Developer ID and an Apple ID", { ...ID, ...APPLE_ID }, { codesign: true, notarize: true }],
  ["a Developer ID and an API key", { ...ID, ...API_KEY }, { codesign: true, notarize: true }],
  ["a Developer ID alone", ID, { codesign: true, notarize: false }],
  ["notarization without an identity", APPLE_ID, { codesign: false, notarize: false }],
  [
    "an Apple ID with no team",
    { ...ID, ...APPLE_ID, COLLIE_TEAMID: "" },
    { codesign: true, notarize: false },
  ],
  [
    "an API key with no issuer",
    { ...ID, COLLIE_APPLEAPIKEY: "ABC123DEFG" },
    { codesign: true, notarize: false },
  ],
])("%s", (_, env, signing) => {
  expect(macSigning(env)).toEqual(signing);
});
