import { eslintCompatPlugin } from "@oxlint/plugins";

import { noHostClockRule } from "./rules/no-host-clock.ts";

const colliePlugin = eslintCompatPlugin({
  meta: { name: "collie" },
  rules: { "no-host-clock": noHostClockRule },
});

export default colliePlugin;
