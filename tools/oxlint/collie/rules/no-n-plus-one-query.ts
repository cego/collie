import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

import { enclosingLoop, memberName, templateStaticText } from "./shared.ts";

const POINT_READ_METHODS = new Set(["fact", "lines", "control", "controlsOf", "run"]);
const STORE_RECEIVERS = new Set(["store", "records", "runRecords"]);
const WRITE_SQL = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

function usesSqlIn(node: ESTree.TemplateLiteral): boolean {
  return node.expressions.some(
    (expr) => expr.type === "CallExpression" && memberName(expr.callee) === "sql.in",
  );
}

function insideTransaction(node: ESTree.Node): boolean {
  for (let at = node.parent; at != null; at = at.parent) {
    if (
      at.type === "CallExpression" &&
      at.callee.type === "MemberExpression" &&
      !at.callee.computed &&
      at.callee.property.type === "Identifier" &&
      at.callee.property.name === "withTransaction"
    ) {
      return true;
    }
  }
  return false;
}

export const noNPlusOneQueryRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow SQL SELECT queries, unbatched SQL writes outside a transaction, and single-Run Store/RunRecords point reads inside loops or Effect.forEach callbacks; batch with sql.in, sql.withTransaction, and withHeldBatch instead.",
    },
    messages: {
      nPlusOne:
        "{{what}} runs inside a loop (N+1 query risk). Batch reads with `sql.in(...)` / `factsOf` / `linesOf` / `withHeldBatch` (or wrap writes in `sql.withTransaction`), or document why sequential execution is required.",
    },
  },
  create(context) {
    return {
      TaggedTemplateExpression(node) {
        if (node.tag.type !== "Identifier" || node.tag.name !== "sql") return;
        if (usesSqlIn(node.quasi)) return;
        if (enclosingLoop(node, false) === null) return;
        if (WRITE_SQL.test(templateStaticText(node.quasi)) && insideTransaction(node)) return;
        context.report({
          node,
          messageId: "nPlusOne",
          data: { what: "sql`...`" },
        });
      },
      CallExpression(node) {
        if (
          node.callee.type !== "MemberExpression" ||
          node.callee.computed ||
          node.callee.object.type !== "Identifier" ||
          node.callee.property.type !== "Identifier"
        ) {
          return;
        }
        const receiver = node.callee.object.name;
        const method = node.callee.property.name;
        if (!STORE_RECEIVERS.has(receiver) || !POINT_READ_METHODS.has(method)) return;
        if (enclosingLoop(node, false) === null) return;
        context.report({
          node,
          messageId: "nPlusOne",
          data: { what: `${receiver}.${method}()` },
        });
      },
    };
  },
});
