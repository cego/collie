import { Effect } from "effect";
import { tellHost } from "../../src/tell-host";

const [state, path] = Bun.argv.slice(2);
await Effect.runPromise(tellHost(state!, [path!], true));
