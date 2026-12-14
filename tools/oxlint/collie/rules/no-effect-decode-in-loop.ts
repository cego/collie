import { defineRule } from "@oxlint/plugins";

import { enclosingLoop, memberName } from "./shared.ts";

const CODECS = new Set([
  "Schema.decodeEffect",
  "Schema.decodeUnknownEffect",
  "Schema.decodeUnknownOption",
  "Schema.decodeOption",
  "Schema.encodeEffect",
  "Schema.encodeUnknownEffect",
]);

export const noEffectDecodeInLoopRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow constructing Effect Schema decoders/encoders inside loops or iterator callbacks; hoist the codec to module or outer scope.",
    },
    messages: {
      decodeInLoop:
        "{{what}} constructs a Schema codec inside a loop. Hoist `const codec = {{what}}(...)` to module or outer scope and call the hoisted function inside the loop.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = memberName(node.callee);
        if (name === null || !CODECS.has(name)) return;
        if (enclosingLoop(node, true) === null) return;
        context.report({
          node,
          messageId: "decodeInLoop",
          data: { what: name },
        });
      },
    };
  },
});
