// WARNING: no I/O and no Bun-only import: the board model, which a browser bundles, carries these.
import { Schema } from "effect";

export const SpecTicketView = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  blockedBy: Schema.Array(Schema.String),
  criteria: Schema.Array(Schema.String),
  afterMerge: Schema.Array(Schema.String),
});

export const SpecView = Schema.Struct({
  revision: Schema.Finite,
  at: Schema.String,
  actor: Schema.String,
  rationale: Schema.NullOr(Schema.String),
  objective: Schema.String,
  done: Schema.NullOr(Schema.String),
  text: Schema.String,
  tickets: Schema.Array(SpecTicketView),
  // WARNING: where it came from, so an adopted revision opens its Run's plan as it stood.
  source: Schema.NullOr(
    Schema.Struct({
      kind: Schema.String,
      run: Schema.NullOr(Schema.String),
      machine: Schema.NullOr(Schema.String),
      plan: Schema.NullOr(Schema.String),
      planDigest: Schema.NullOr(Schema.String),
    }),
  ),
});

export const PostView = Schema.Struct({
  seq: Schema.Finite,
  id: Schema.String,
  kind: Schema.String,
  at: Schema.String,
  actor: Schema.Struct({ by: Schema.String, kind: Schema.String }),
  text: Schema.String,
  about: Schema.Array(Schema.String),
  source: Schema.NullOr(
    Schema.Struct({
      kind: Schema.String,
      run: Schema.NullOr(Schema.String),
      agent: Schema.NullOr(Schema.String),
      revision: Schema.NullOr(Schema.Finite),
    }),
  ),
});

export const TaskContextRead = Schema.Struct({
  task: Schema.String,
  label: Schema.String,
  instruction: Schema.NullOr(Schema.String),
  current: Schema.NullOr(SpecView),
  spec: Schema.NullOr(SpecView),
  revisions: Schema.Array(SpecView),
  // WARNING: present only where two revisions were named: the Plan view compares them and no other.
  comparison: Schema.NullOr(
    Schema.Struct({
      from: Schema.Finite,
      to: Schema.Finite,
      rationale: Schema.NullOr(Schema.String),
      sections: Schema.Array(
        Schema.Struct({
          heading: Schema.String,
          added: Schema.Array(Schema.String),
          removed: Schema.Array(Schema.String),
        }),
      ),
      addedTickets: Schema.Array(SpecTicketView),
      removedTickets: Schema.Array(SpecTicketView),
      changedTickets: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          title: Schema.String,
          added: Schema.Array(Schema.String),
          removed: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
  activity: Schema.Struct({ posts: Schema.Array(PostView), older: Schema.Finite }),
  decisions: Schema.Array(Schema.String),
  unresolved: Schema.Array(Schema.String),
});
export type TaskContextRead = typeof TaskContextRead.Type;
