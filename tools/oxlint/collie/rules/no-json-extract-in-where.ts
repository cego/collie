import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

import { templateStaticText } from "./shared.ts";

const DDL_PATTERN = /^\s*(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE)\b/i;
const QUERY_WITH_JSON_EXTRACT =
  /(?:\b(?:WHERE|ORDER\s+BY)\b[\s\S]*\bjson_extract\s*\(|\bjson_extract\s*\([^)]*\)\s*(?:=|<>|!=|IS\b|IN\b|LIKE\b|<|>))/i;

export const noJsonExtractInWhereRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow json_extract(...) in SQL WHERE or ORDER BY clauses; promote hot filter/sort fields to real typed indexed columns.",
    },
    messages: {
      jsonExtractInWhere:
        "json_extract(...) in a WHERE or ORDER BY clause forces JSON parsing on rows. Promote hot filter/sort fields to real typed indexed columns (or document an indexed expression).",
    },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string) => {
      if (DDL_PATTERN.test(text)) return;
      if (!QUERY_WITH_JSON_EXTRACT.test(text)) return;
      context.report({
        node,
        messageId: "jsonExtractInWhere",
      });
    };
    return {
      TaggedTemplateExpression(node) {
        if (node.tag.type !== "Identifier" || node.tag.name !== "sql") return;
        check(node, templateStaticText(node.quasi));
      },
      Literal(node) {
        if (typeof node.value !== "string") return;
        if (!/\bSELECT\b|\bUPDATE\b|\bDELETE\b/i.test(node.value)) return;
        check(node, node.value);
      },
    };
  },
});
