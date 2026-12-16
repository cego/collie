import * as Str from "effect/String";
import { Schema } from "effect";

export const ArtefactDate = Schema.Struct({
  at: Schema.String,
  provenance: Schema.String,
});
export const ProviderObservation = Schema.Struct({
  name: Schema.String,
  namespace: Schema.NullOr(Schema.String),
  resource: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  provenance: Schema.String,
  observedAt: Schema.String,
});
export type ProviderObservation = typeof ProviderObservation.Type;
export const Artefact = Schema.Struct({
  installation: Schema.optionalKey(Schema.String),
  id: Schema.String,
  // WARNING: a Project-owned artefact has no run; only a request naming a Project or asking for Projects is sent one.
  run: Schema.optionalKey(Schema.String),
  owner: Schema.optionalKey(Schema.String),
  kind: Schema.String,
  role: Schema.String,
  title: Schema.String,
  ref: Schema.String,
  source: Schema.String,
  mediaType: Schema.String,
  size: Schema.Int,
  revision: Schema.Int,
  digest: Schema.String,
  created: Schema.optionalKey(Schema.NullOr(ArtefactDate)),
  updated: Schema.optionalKey(Schema.NullOr(ArtefactDate)),
  registeredAt: Schema.String,
  observedAt: Schema.String,
  detectedAt: Schema.String,
  seen: Schema.NullOr(Schema.Struct({ revision: Schema.Int, at: Schema.String })),
  sourceAvailability: Schema.String,
  retainedAvailability: Schema.String,
  reason: Schema.NullOr(Schema.String),
  metadata: Schema.optionalKey(Schema.Json),
  tracking: Schema.optionalKey(Schema.Literals(["local", "snapshot"])),
  registeredBy: Schema.optionalKey(Schema.Json),
  pending: Schema.optionalKey(Schema.Boolean),
  stale: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(ProviderObservation),
  export: Schema.optionalKey(Schema.Struct({ source: Schema.String, availability: Schema.String })),
  removed: Schema.optionalKey(Schema.Struct({ at: Schema.String, by: Schema.String })),
});
export type Artefact = typeof Artefact.Type;
export const isProjectOwner = Str.startsWith("project-");
export const ownerOf = (item: Artefact) => item.owner ?? item.run ?? "";
export const ArtefactCollection = Schema.Struct({ items: Schema.Array(Artefact) });
export type ArtefactCollection = typeof ArtefactCollection.Type;

export const RegisterArtefact = Schema.Struct({
  path: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  snapshot: Schema.optional(Schema.Boolean),
  provider: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      namespace: Schema.optional(Schema.String),
      resource: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
    }),
  ),
  metadata: Schema.optional(Schema.Json),
  created: Schema.optional(Schema.String),
  updated: Schema.optional(Schema.String),
});
export type RegisterArtefact = typeof RegisterArtefact.Type;
// WARNING: exactly one is given; the host refuses both or neither.
export const ArtefactOwner = {
  runId: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
};
export const ArtefactRegistered = Schema.Struct({
  address: Schema.Struct({
    installation: Schema.String,
    owner: Schema.optionalKey(Schema.String),
    run: Schema.optionalKey(Schema.String),
    id: Schema.String,
  }),
  item: Artefact,
  retained: Schema.Struct({ revision: Schema.Int, digest: Schema.String, size: Schema.Int }),
});

export const SLOTS_PER_MS = 2 ** 20;
export const ArtefactKey = Schema.Struct({
  detectedAt: Schema.String,
  run: Schema.String,
  id: Schema.String,
});
export type ArtefactKey = typeof ArtefactKey.Type;
export const ArtefactSearch = Schema.Struct({
  query: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  projects: Schema.optional(
    Schema.Boolean.annotate({ description: "Include every Project's own artefacts" }),
  ),
  kind: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  unseen: Schema.optional(Schema.Boolean),
  after: Schema.optional(ArtefactKey),
  limit: Schema.optional(Schema.Int),
  written: Schema.optional(Schema.Boolean),
});
export type ArtefactSearch = typeof ArtefactSearch.Type;
export const ArtefactMatches = Schema.Struct({
  items: Schema.Array(Artefact),
  more: Schema.Boolean,
  coverage: Schema.Struct({ runs: Schema.Int, indexed: Schema.Int }),
});
export type ArtefactMatches = typeof ArtefactMatches.Type;
