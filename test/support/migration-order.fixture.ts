import { Effect } from "effect";
import * as Migrator from "effect/sql/Migrator";

export const migrationSteps = {
  ledgers: Effect.void,
  tasks: Effect.void,
  registers: Effect.void,
  proposals: Effect.void,
  launches: Effect.void,
  reports: Effect.void,
  runRecords: Effect.void,
  mrStates: Effect.void,
};

export const problem = (record: Parameters<typeof Migrator.fromRecord>[0]) =>
  Effect.map(Migrator.fromRecord(record), (loaded) => {
    let next = 1;
    for (const [id] of loaded) {
      while (id > next && [5, 25, 52, 57].includes(next)) {
        next++;
      }
      if (id < next) {
        return `duplicate migration ${id}`;
      }
      if (id > next) {
        return `missing migration ${next}`;
      }
      next++;
    }
    return null;
  });
