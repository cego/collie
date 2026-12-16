import { defineRule } from "@oxlint/plugins";

import type { ESTree, Variable } from "@oxlint/plugins";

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
const DRIVERS = new Set(["Effect.repeat", "Effect.retry", "Stream.repeat", "Stream.retry"]);
const DELAYS = new Set([
  "Schedule.spaced",
  "Schedule.fixed",
  "Schedule.exponential",
  "Schedule.fibonacci",
  "Schedule.windowed",
  "Schedule.addDelay",
  "Schedule.modifyDelay",
  "Schedule.cron",
  "Schedule.duration",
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

function inSchedule(node: ESTree.Node): boolean {
  for (
    let child: ESTree.Node = node, at = node.parent;
    at != null && !FUNCTIONS.has(at.type);
    child = at, at = at.parent
  ) {
    if (at.type === "CallExpression" && DRIVERS.has(memberName(at.callee) ?? "")) {
      return at.arguments.at(-1) === child;
    }
  }
  return false;
}

type Resolve = (node: ESTree.Node) => ESTree.Node;

function delayed(node: ESTree.Node, resolve: Resolve): boolean {
  const value = resolve(node);
  if (value.type === "CallExpression") {
    if (DELAYS.has(memberName(value.callee) ?? "")) return true;
    return [value.callee, ...value.arguments].some((one) => delayed(one, resolve));
  }
  if (value.type === "MemberExpression") return delayed(value.object, resolve);
  if (value.type === "ObjectExpression") {
    return value.properties.some(
      (property) => property.type === "Property" && delayed(property.value, resolve),
    );
  }
  return false;
}

function loopArgument(fn: ESTree.Node): boolean {
  const object = fn.parent?.type === "Property" ? fn.parent.parent : null;
  const call = object?.type === "ObjectExpression" ? object.parent : null;
  return call?.type === "CallExpression" && EFFECT_LOOPS.has(memberName(call.callee) ?? "");
}

function loopOf(node: ESTree.Node, loops: ReadonlySet<string> = LOOPS): ESTree.Node | null {
  for (let at = node.parent; at != null; at = at.parent) {
    if (loops.has(at.type)) return at;
    if (at.type === "CallExpression") {
      if (EFFECT_LOOPS.has(memberName(at.callee) ?? "")) return at;
      if (
        at.callee.type === "MemberExpression" &&
        !at.callee.computed &&
        at.callee.property.type === "Identifier" &&
        at.callee.property.name === "pipe" &&
        at.arguments.some((arg) =>
          EFFECT_LOOPS.has(memberName(arg.type === "CallExpression" ? arg.callee : arg) ?? ""),
        )
      )
        return at;
    }
    if (FUNCTIONS.has(at.type) && !(at.type === "FunctionExpression" && at.generator)) {
      return loopArgument(at) ? at : null;
    }
  }
  return null;
}

const isNode = (value: unknown): value is ESTree.Node =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

function nodes(node: ESTree.Node): ReadonlyArray<ESTree.Node> {
  return [
    node,
    ...Object.entries(node).flatMap(([key, value]) =>
      key === "parent" ||
      (key === "property" && node.type === "MemberExpression" && !node.computed) ||
      (key === "key" && node.type === "Property" && !node.computed)
        ? []
        : (Array.isArray(value) ? value : [value]).filter(isNode).flatMap(nodes),
    ),
  ];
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
    const resolve: Resolve = (node) => {
      const seen = new Set<ESTree.Node>();
      let value = node;
      while (value.type === "Identifier" && !seen.has(value)) {
        seen.add(value);
        const name = value.name;
        let scope: ReturnType<typeof context.sourceCode.getScope> | null =
          context.sourceCode.getScope(value);
        while (scope !== null && !scope.set.has(name)) scope = scope.upper;
        const declarator = scope?.set.get(name)?.defs[0]?.node;
        if (declarator?.type !== "VariableDeclarator" || declarator.init == null) break;
        value = declarator.init;
      }
      return value;
    };
    const within = (node: ESTree.Node, loop: ESTree.Node) =>
      node.range[0] >= loop.range[0] && node.range[1] <= loop.range[1];
    const varies = (
      duration: ESTree.Node,
      loop: ESTree.Node,
      seen: Set<Variable> = new Set(),
    ): boolean =>
      nodes(duration).some((part) => {
        const read = memberName(part);
        if ((read === "Date.now" || read?.startsWith("Clock.") === true) && within(part, loop)) {
          return true;
        }
        if (part.type !== "Identifier") return false;
        let scope: ReturnType<typeof context.sourceCode.getScope> | null =
          context.sourceCode.getScope(part);
        while (scope !== null && !scope.set.has(part.name)) scope = scope.upper;
        const variable = scope?.set.get(part.name);
        if (variable === undefined || seen.has(variable)) return false;
        const writes = variable.references.filter(
          (reference) =>
            reference.isWrite() && !reference.init && within(reference.identifier, loop),
        );
        if (writes.length > 0) {
          const already = new Set(seen);
          already.add(variable);
          return writes.some((reference) => {
            const write = reference.identifier.parent;
            if (write?.type === "UpdateExpression") return true;
            if (write?.type !== "AssignmentExpression" || write.left !== reference.identifier) {
              return false;
            }
            if (write.operator !== "=") return true;
            if (write.right.type === "Identifier" && write.right.name === part.name) {
              return false;
            }
            if (
              write.right.type === "BinaryExpression" &&
              nodes(write.right).some(
                (inner) => inner.type === "Identifier" && inner.name === part.name,
              )
            ) {
              return true;
            }
            return varies(write.right, loop, already);
          });
        }
        const declarator = variable.defs[0]?.node;
        return (
          declarator?.type === "VariableDeclarator" &&
          declarator.init != null &&
          within(declarator, loop) &&
          varies(declarator.init, loop, seen)
        );
      });
    return {
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "setInterval") {
          report(node, "setInterval");
          return;
        }
        const name = memberName(node.callee);
        if (name === null) return;
        const given = node.arguments.at(-1);
        if (CLOCKS.has(name) && !inSchedule(node)) {
          report(node, name);
        } else if (name === "Effect.repeat") {
          if (given !== undefined && given.type !== "SpreadElement" && hasSchedule(given)) {
            report(node, "Effect.repeat with a schedule");
          }
        } else if (DRIVERS.has(name)) {
          if (given !== undefined && delayed(given, resolve)) {
            report(node, `${name} with a delayed Schedule`);
          }
        } else if (name === "Effect.sleep" && loopOf(node) !== null) {
          report(node, "A sleep in a loop");
        } else if (name === "Effect.timeoutOption" && given !== undefined) {
          const loop = loopOf(node);
          if (loop !== null && !varies(given, loop)) {
            report(node, "A timeout in a loop");
          }
        }
      },
    };
  },
});
