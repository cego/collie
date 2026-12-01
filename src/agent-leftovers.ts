export const OWNER_STATE_DIR = "COLLIE_OWNER_STATE_DIR";
export const OWNER_RUN = "COLLIE_OWNER_RUN";
export const OWNER_AGENT = "COLLIE_OWNER_AGENT";

export interface AgentMark {
  readonly stateDir: string;
  readonly run: string;
  readonly agent: string;
}

// WARNING: set only where absent, so a nested host's whole stack still names the outermost agent.
export const ownerOf = (env: Readonly<Record<string, string>>, own: AgentMark) =>
  env[OWNER_AGENT]
    ? {
        [OWNER_STATE_DIR]: env[OWNER_STATE_DIR] ?? "",
        [OWNER_RUN]: env[OWNER_RUN] ?? "",
        [OWNER_AGENT]: env[OWNER_AGENT],
      }
    : { [OWNER_STATE_DIR]: own.stateDir, [OWNER_RUN]: own.run, [OWNER_AGENT]: own.agent };
