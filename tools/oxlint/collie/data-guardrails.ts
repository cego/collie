export const dataGuardrailOverrides = [
  {
    files: ["src/**"],
    rules: {
      "collie/no-effect-decode-in-loop": "error",
      "collie/no-n-plus-one-query": "error",
      "collie/no-wide-without-rowid": "error",
      "collie/no-json-extract-in-where": "error",
    },
  },
  {
    // WARNING: one-time file-to-SQLite migration importer runs inside the caller's transaction.
    files: ["src/records-import.ts"],
    rules: {
      "collie/no-n-plus-one-query": "off",
    },
  },
];
