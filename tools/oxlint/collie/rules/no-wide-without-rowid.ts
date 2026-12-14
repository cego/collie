import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

import { templateStaticText } from "./shared.ts";

const CREATE_WITHOUT_ROWID = /\bCREATE\s+TABLE\b[\s\S]*\bWITHOUT\s+ROWID\b/i;
const WIDE_PAYLOAD_COLUMN = /\b(line|data|record|body)\s+TEXT\b/i;

export const noWideWithoutRowidRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow CREATE TABLE ... WITHOUT ROWID when the table stores a wide TEXT payload column (line, data, record, body).",
    },
    messages: {
      wideWithoutRowid:
        "CREATE TABLE ... WITHOUT ROWID with wide TEXT payload column '{{column}}' causes B-tree overflow bloat and pollutes the page cache. Use a standard ROWID table and split cold blobs.",
    },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string) => {
      if (!CREATE_WITHOUT_ROWID.test(text)) return;
      const match = WIDE_PAYLOAD_COLUMN.exec(text);
      if (match === null) return;
      context.report({
        node,
        messageId: "wideWithoutRowid",
        data: { column: match[1] ?? "TEXT" },
      });
    };
    return {
      TemplateLiteral(node) {
        check(node, templateStaticText(node));
      },
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
    };
  },
});
