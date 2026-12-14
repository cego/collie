import type { ESTree } from "@oxlint/plugins";

export const JS_LOOPS = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

export const ITERATOR_CALLS = new Set([
  "Effect.forEach",
  "Arr.map",
  "Arr.flatMap",
  "Arr.filterMap",
  "Arr.reduce",
  "Array.map",
  "Array.flatMap",
  "Array.filterMap",
  "Stream.map",
  "Stream.mapEffect",
]);

const NON_LOOP_RECEIVERS = new Set([
  "Effect",
  "Option",
  "Result",
  "Exit",
  "Cause",
  "Schedule",
  "Schema",
  "Layer",
  "Config",
  "Context",
]);

export const ITERATOR_METHODS = new Set(["map", "flatMap", "forEach", "filterMap", "reduce"]);

export const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

export function memberName(callee: ESTree.Node): string | null {
  if (callee.type !== "MemberExpression" || callee.computed) return null;
  if (callee.object.type !== "Identifier" || callee.property.type !== "Identifier") return null;
  return `${callee.object.name}.${callee.property.name}`;
}

function isIteratorCallback(fn: ESTree.Node): boolean {
  const parent = fn.parent;
  if (parent == null || parent.type !== "CallExpression") return false;
  const name = memberName(parent.callee);
  if (name !== null) {
    if (ITERATOR_CALLS.has(name)) return true;
    const obj = name.slice(0, name.indexOf("."));
    if (NON_LOOP_RECEIVERS.has(obj)) return false;
  }
  if (
    parent.callee.type === "MemberExpression" &&
    !parent.callee.computed &&
    parent.callee.property.type === "Identifier" &&
    ITERATOR_METHODS.has(parent.callee.property.name)
  ) {
    return true;
  }
  return false;
}

function isEffectForEachCallback(fn: ESTree.Node): boolean {
  const parent = fn.parent;
  if (parent?.type !== "CallExpression") return false;
  return memberName(parent.callee) === "Effect.forEach";
}

export function enclosingLoop(
  node: ESTree.Node,
  includeArrayIterators: boolean,
): ESTree.Node | null {
  for (let child: ESTree.Node = node, at = node.parent; at != null; child = at, at = at.parent) {
    if (JS_LOOPS.has(at.type)) {
      if (
        (at.type === "ForOfStatement" || at.type === "ForInStatement") &&
        (at.right === child || at.left === child)
      ) {
        continue;
      }
      if (at.type === "ForStatement" && at.init === child) {
        continue;
      }
      return at;
    }
    if (FUNCTIONS.has(at.type)) {
      if (at.type === "FunctionExpression" && at.generator) {
        const genCall = at.parent;
        if (genCall?.type === "CallExpression" && memberName(genCall.callee) === "Effect.gen") {
          continue;
        }
      }
      if (includeArrayIterators && isIteratorCallback(at)) return at;
      if (!includeArrayIterators && isEffectForEachCallback(at)) return at;
      return null;
    }
  }
  return null;
}

export function templateStaticText(node: ESTree.TemplateLiteral): string {
  return node.quasis.map((q) => q.value.raw).join(" ? ");
}
