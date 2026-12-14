import { eslintCompatPlugin } from "@oxlint/plugins";

import { noEffectDecodeInLoopRule } from "./rules/no-effect-decode-in-loop.ts";
import { noHostClockRule } from "./rules/no-host-clock.ts";
import { noJsonExtractInWhereRule } from "./rules/no-json-extract-in-where.ts";
import { noNPlusOneQueryRule } from "./rules/no-n-plus-one-query.ts";
import { noWideWithoutRowidRule } from "./rules/no-wide-without-rowid.ts";

const colliePlugin = eslintCompatPlugin({
  meta: { name: "collie" },
  rules: {
    "no-host-clock": noHostClockRule,
    "no-effect-decode-in-loop": noEffectDecodeInLoopRule,
    "no-n-plus-one-query": noNPlusOneQueryRule,
    "no-wide-without-rowid": noWideWithoutRowidRule,
    "no-json-extract-in-where": noJsonExtractInWhereRule,
  },
});

export default colliePlugin;
