# A Connection renews on the host and alerts when broken

**Status: accepted, built.** Supersedes D3 of
[ADR-draft-a-message-on-a-humans-say-is-posted-as-that-human](draft-a-message-on-a-humans-say-is-posted-as-that-human.md):
each host renews the Slack grant, and Desktop no longer does. Amends D1 of
[ADR-draft-a-connection-is-declared-and-read](draft-a-connection-is-declared-and-read.md):
the registry also reads Docker. Builds on
[ADR-draft-a-connection-is-declared-and-read](draft-a-connection-is-declared-and-read.md),
[ADR-0057](0057-a-machine-reaches-another-over-a-paired-link.md) and
[ADR-0015](0015-one-local-host-owns-a-state-directory.md).

## What was true before

A [Connection](../../CONTEXT.md) was read only when something asked. Slack's rotating user
grant was renewed only by Desktop, so a Machine whose 12-hour token expired while Desktop was
closed or asleep stayed `broken` until Desktop opened again. A Run that met a broken login
logged a line in its record, put the error at the end of its waiting status, or quietly fell
back: review Run `run-88663049` failed to react in Slack with `token_expired` and only its
status line said so. Container registry logins were not a Connection at all: an expired 7-day
`registry.cego.dk` JWT made a release's local Docker checks exit 125, which spent a fix round,
parked the Run as `release-failed` and started a Heal that could not help.

## Decision

**D1. The host renews what can be renewed.** Each host renews Slack's grant and a glab OAuth2
login on a 5-minute round starting with the host, and renews Slack once on demand when a
token is found expired or Slack answers `token_expired`. One semaphore per grant file
serializes every renewal on a Machine. A PAT, a GitHub token, Helle's token, a Linear MCP
configuration and a registry login have no refresh endpoint Collie may use, so they are
watched, not renewed. Desktop keeps the interactive PKCE sign-in and sign-out and gives up
renewal.

**D2. Slack's grant is a versioned record with one order.** The host stores a
`SlackGrantRecord`, a grant (`sessionId`, `signedInAt`, `generation`, `updatedAt` and the
tokens) or a `signed_out` tombstone, at `0600`, and writes `slack-user.env` from it. Every
host, peer and Desktop orders records the same way: the later sign-in or sign-out wins, ties
to the sign-out; within one sign-in the higher generation wins. A write that is not newer is
ignored, so no reconnecting Machine or Desktop can put back an older grant, and a sign-out is
never undone by a Machine that slept through it.

**D3. Paired hosts share the grant and take turns to renew.** A host pushes every record it
renews or accepts to its live peers, and each peer link exchanges records when it connects.
Slack's refresh token is single-use, so only one host should spend it: the live host whose
installation id sorts first renews 60 minutes before expiry, and the others wait until 25
minutes are left. When Slack refuses a refresh token anyway, the host asks its live peers for a
newer record before it calls Slack broken. Reading and setting the record are host RPCs that
only `host` and `desktop` actors may call, because the record carries tokens.

**D4. One host service decides when a Connection is alarming.** `ConnectionHealth` takes every
reading — its own 5-minute sweep, front-door reads, `host.connection(id)` — and every failure a
caller reports, and keeps per-Connection state without secrets in the state directory. A
`broken` reading caused by the login, token, scope or configuration opens an alert at once; a
timeout or network failure opens one only on the second sweep in a row. `absent` opens one only
after the Connection was `ok` there or when a caller needed it. A never-configured Connection
and an intentional Slack sign-out never alert. An `ok` reading ends the alert.

**D5. Callers report; they do not decide.** Forge HTTP reports a request still refused after
its retry; Slack's notifier, approval share, permalink target and review reactions report an
auth failure but not a message they could not find; Helle's calls report a credentials error,
401 or 403; the host's `verify` reports a check a container registry refused. Each keeps its
own fallback and Run note. `release`, `tune-up` and the delivering Workflows park a check the
registry refused as `login-missing`, which never heals, instead of spending a fix round.

**D6. An alert is loud once per episode and clears itself.** An episode is keyed by its
Connection and `since`. The host streams the active alerts over an additive `connectionAlerts`
RPC to Desktop's banner and Settings mark and to `collie board`, sends one `connection-broken`
notification with the request sound, and writes a `decision` News item to every live Herd.
When the Connection reads `ok` the list empties, the banner and strip go, and the News item is
superseded; a later failure is a new episode. An alert about Slack is not posted to Slack.

**D7. `docker` is a Connection read offline.** The probe reads
`${DOCKER_CONFIG:-~/.docker}/config.json` and decodes JWT passwords' `exp`, so an expiring SSO
registry login is seen before a Run pulls, with no daemon or network. No credential leaves the
file. `PROTOCOL` stays 5: the RPCs are additive, an older client drops the unknown id, and an
older host's missing stream reads as no alerts.

## Considered and not chosen

- **Keep Slack renewal in Desktop and renew more often.** Headless Machines are exactly the ones
  Desktop is not watching; anything Desktop-only fails them overnight.
- **Every host renews independently.** Two hosts spending one single-use refresh token
  invalidate each other. A distributed lock needs a quorum a two-Machine Flock with a sleeping
  laptop cannot give; a deterministic leader plus a later fallback window and adoption from
  peers needs none.
- **Last write wins by wall clock.** A Desktop reconnecting with the grant in
  `$XDG_CONFIG_HOME/collie-desktop/credentials` would overwrite a newer renewal; ordering by
  sign-in time and generation does not depend on who wrote last.
- **Alert on every non-`ok` reading.** First-run Machines without Helle, Linear or Slack would
  be red forever, and one Wi-Fi drop would page the human; alerts that cry wolf stop being read.
- **Let each Run surface its own failure.** That is what hid `token_expired` in a status line;
  a Connection belongs to the Machine, so the Machine's host reports it once for every Run.
- **Ask the Docker daemon or the registry.** It needs the socket, the network and a registry
  per host; the JWT's `exp` is in the file and covers the SSO logins that actually expire.

## Consequences

- A Machine keeps Slack and OAuth2 GitLab working with Desktop closed; a laptop that wakes takes
  the newer grant from a peer rather than racing it.
- A broken login is seen within one sweep, or at the first call that meets it, on every front
  door at once, with the cause and fix (and the Machine in Desktop's banner and OS notifications).
- A Machine that only has an old `slack-user.env` cannot renew until it is signed in again or
  given a grant by a peer.
- A registry login stored in a credential store or helper is trusted, not checked; only inline
  JWT logins are read for expiry, and a check the registry refuses is still caught when it runs.
- The cause classifiers are pattern lists over error text; a service that words a failure
  differently is treated as transient or not reported until it is added.
