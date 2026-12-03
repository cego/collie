import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

const CLOCKS = new Set(["Schedule.spaced", "Schedule.fixed", "Stream.tick"]);
const LOOPS = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);
const EFFECT_LOOPS = new Set([
  "Effect.forever",
  "Effect.repeat",
  "Effect.loop",
  "Effect.whileLoop",
]);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function memberName(callee: ESTree.Node): string | null {
  if (callee.type !== "MemberExpression" || callee.computed) return null;
  if (callee.object.type !== "Identifier" || callee.property.type !== "Identifier") return null;
  return `${callee.object.name}.${callee.property.name}`;
}

function hasSchedule(argument: ESTree.Node): boolean {
  if (argument.type !== "ObjectExpression") return true;
  return argument.properties.some(
    (property) =>
      property.type === "Property" &&
      property.key.type === "Identifier" &&
      (property.key.name === "schedule" || property.key.name === "times"),
  );
}

function inRepeat(node: ESTree.Node): boolean {
  for (let at = node.parent; at != null && !FUNCTIONS.has(at.type); at = at.parent) {
    if (at.type === "CallExpression" && memberName(at.callee) === "Effect.repeat") return true;
  }
  return false;
}

function inLoop(node: ESTree.Node): boolean {
  for (let at = node.parent; at != null; at = at.parent) {
    if (LOOPS.has(at.type)) return true;
    if (at.type === "CallExpression") {
      if (EFFECT_LOOPS.has(memberName(at.callee) ?? "")) return true;
      if (
        at.callee.type === "MemberExpression" &&
        !at.callee.computed &&
        at.callee.property.type === "Identifier" &&
        at.callee.property.name === "pipe" &&
        at.arguments.some((arg) =>
          EFFECT_LOOPS.has(memberName(arg.type === "CallExpression" ? arg.callee : arg) ?? ""),
        )
      )
        return true;
    }
    if (FUNCTIONS.has(at.type) && !(at.type === "FunctionExpression" && at.generator)) return false;
  }
  return false;
}

/** A clock in the host wakes an idle host; only a syncer of an outside world that cannot tell the host keeps one. */
export const noHostClockRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow clocks (Schedule.spaced, Schedule.fixed, Stream.tick, setInterval, Effect.repeat with a schedule, a sleep in a loop) in host code outside its syncer modules.",
    },
    messages: {
      clock:
        "{{what}} is a clock in host code: the host works only when asked or told. Wait on the event that moves it, or move the loop into a syncer module named for the outside world it reads.",
    },
  },
  create(context) {
    const report = (node: ESTree.Node, what: string) =>
      context.report({ node, messageId: "clock", data: { what } });
    return {
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "setInterval") {
          report(node, "setInterval");
          return;
        }
        const name = memberName(node.callee);
        if (name === null) return;
        if (CLOCKS.has(name) && !inRepeat(node)) {
          report(node, name);
        } else if (name === "Effect.repeat") {
          const given = node.arguments.at(-1);
          if (given !== undefined && given.type !== "SpreadElement" && hasSchedule(given)) {
            report(node, "Effect.repeat with a schedule");
          }
        } else if (name === "Effect.sleep" && inLoop(node)) {
          report(node, "A sleep in a loop");
        }
      },
    };
  },
});
