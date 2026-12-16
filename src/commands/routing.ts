import * as Arr from "effect/Array";
import { Clock, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { FALLBACK_DEFAULTS, loadDefaults } from "../config";
import { catalogueReadings, usageReadings } from "../lifecycle";
import { err } from "../operations";
import { machineName } from "../peers";
import { inspectRoutes, isWorkDomain, routingLines, WORK_DOMAINS } from "../routing";
import { roomFor } from "../usage-model";
import { answering, cliDoor } from "./shared";

export const routing = Command.make(
  "routing",
  {
    domain: Flag.String("domain").pipe(
      Flag.withDescription(`Only this work domain: ${Arr.join(WORK_DOMAINS, ", ")}`),
      Flag.optional,
    ),
  },
  ({ domain }) =>
    answering((env) =>
      Effect.gen(function* () {
        const only = Option.getOrNull(domain);
        if (only !== null && !isWorkDomain(only)) {
          return err(
            "invalid_input",
            `No domain "${only}"; it is one of ${Arr.join(WORK_DOMAINS, ", ")}.`,
          );
        }
        const door = yield* cliDoor(env);
        const catalogues = yield* catalogueReadings(env, door);
        if (!catalogues.ok) {
          return catalogues;
        }
        const usage = yield* usageReadings(env, door);
        if (!usage.ok) {
          return usage;
        }
        const defaults = yield* loadDefaults(env.userDir).pipe(
          Effect.orElseSucceed(() => FALLBACK_DEFAULTS),
        );
        const now = yield* Clock.currentTimeMillis;
        const machine = catalogues.machine ?? machineName();
        const configured =
          defaults.effort === undefined
            ? { harness: defaults.harness, model: defaults.model }
            : { harness: defaults.harness, model: defaults.model, effort: defaults.effort };
        const report = inspectRoutes({
          machine: catalogues.machine,
          routing: defaults.routing,
          modelPool: defaults.modelPool,
          roleModels: defaults.roleModels,
          fallbacks: defaults.fallbacks,
          configured,
          extraModels: defaults.models,
          catalogue: { machine, harnesses: catalogues.value },
          room: roomFor(usage.value, now),
          domain: only ?? undefined,
        });
        return {
          ok: true as const,
          data: report,
          human: routingLines(report),
        };
      }),
    ),
).pipe(Command.withDescription("Which model and fallback chain each role and domain routes to"));
