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
const OPEN_LOOPS = new Set(["ForStatement", "WhileStatement", "DoWhileStatement"]);
const EFFECT_LOOPS = new Set([
  "Effect.forever",
  "Effect.repeat",
  "Effect.loop",
  "Effect.whileLoop",
]);
const DRIVERS = new Set(["Effect.repeat", "Effect.retry", "Stream.repeat", "Stream.retry"]);
const DELAYS = new Set([
  "Schedule.spaced",
  "Schedule.fixed",
  "Schedule.exponential",
  "Schedule.fibonacci",
  "Schedule.windowed",
  "Schedule.addDelay",
  "Schedule.modifyDelay",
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

function inDriver(node: ESTree.Node): boolean {
  for (let at = node.parent; at != null && !FUNCTIONS.has(at.type); at = at.parent) {
    if (at.type === "CallExpression" && DRIVERS.has(memberName(at.callee) ?? "")) return true;
  }
  return false;
}

function delayed(node: ESTree.Node): boolean {
  if (node.type === "CallExpression") {
    if (DELAYS.has(memberName(node.callee) ?? "")) return true;
    return [node.callee, ...node.arguments].some(delayed);
  }
  if (node.type === "MemberExpression") return delayed(node.object);
  if (node.type === "ObjectExpression") {
    return node.properties.some(
      (property) => property.type === "Property" && delayed(property.value),
    );
  }
  return false;
}

function fixedDuration(node: ESTree.Node): boolean {
  if (node.type === "Literal") return true;
  return (
    node.type === "CallExpression" &&
    memberName(node.callee)?.startsWith("Duration.") === true &&
    node.arguments.every((argument) => argument.type === "Literal")
  );
}

function loopArgument(fn: ESTree.Node): boolean {
  const object = fn.parent?.type === "Property" ? fn.parent.parent : null;
  const call = object?.type === "ObjectExpression" ? object.parent : null;
  return call?.type === "CallExpression" && EFFECT_LOOPS.has(memberName(call.callee) ?? "");
}

function inLoop(node: ESTree.Node, loops: ReadonlySet<string> = LOOPS): boolean {
  for (let at = node.parent; at != null; at = at.parent) {
    if (loops.has(at.type)) return true;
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
    if (FUNCTIONS.has(at.type) && !(at.type === "FunctionExpression" && at.generator)) {
      return loopArgument(at);
    }
  }
  return false;
}

export const noHostClockRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow clocks (Schedule.spaced, Schedule.fixed, Stream.tick, setInterval, Effect.repeat with a schedule, a retry or repeat on a delayed Schedule, a sleep or timeout in a loop) in host code outside its syncer modules.",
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
        const given = node.arguments.at(-1);
        if (CLOCKS.has(name) && !inDriver(node)) {
          report(node, name);
        } else if (name === "Effect.repeat") {
          if (given !== undefined && given.type !== "SpreadElement" && hasSchedule(given)) {
            report(node, "Effect.repeat with a schedule");
          }
        } else if (DRIVERS.has(name)) {
          if (given !== undefined && delayed(given)) {
            report(node, `${name} with a delayed Schedule`);
          }
        } else if (name === "Effect.sleep" && inLoop(node)) {
          report(node, "A sleep in a loop");
        } else if (
          name === "Effect.timeoutOption" &&
          given !== undefined &&
          fixedDuration(given) &&
          inLoop(node, OPEN_LOOPS)
        ) {
          report(node, "A timeout in a loop");
        }
      },
    };
  },
});
