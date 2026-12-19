# Collie: the native desktop app

Collie uses a [Rune](https://github.com/anomalyco/rune) shell and the TypeScript
core in `src/bun/index.ts`, compiled into the release as `collie-core`.
`core/platform.ts` carries Effect RPC over stdio and supplies the core's shell port.
The shell speaks `DesktopRpcs`,
subscribes to `flock`, and draws each Machine and
its cards. Pressing a card opens its Task's record on the Overview tab (Plan & chat while the
Task is planned), Go to pane on the Agents tab, and its Flow strip on the Flow tab at the Run's
active Step. The Agents tab and a working Step's Terminal part draw the pane
from the `terminal` stream through libghostty-vt, and send what the human does back
on `terminalSend`. The record's other tabs (Plan & chat, Flow, Review & test, and Evidence with
its Artefacts and Log folds) and the Overview's Summary and merge request folds read `runDetail`
and `runFile`; the Facts are in the Details drawer. Review & test's diff shows the Run's diff
in rune-kit's Diff, where selected lines become review comments. The board's Chat button opens
the Flock chat, which streams turns on `say`; toasts stand at the bottom right of the page's pane,
clear of the chat. Each Machine's saved board is drawn as soon as
`flock` sends it, under a line naming the Machines still being reached. A card's menu has Check
output and Attach files. The toolbar shows each Subscription account's Usage, as today's header
does. An `act` that the host refused has no Try again.

The connection is ready for read-only Flock tools once its bridges and host identity
answer; it does not wait for the host's initial board build. Workspaces, explicitly
Machine-qualified Run reads, and remote file reads remain available while that board
loads. The board stays labelled as connecting, and writes and board actions still
require its complete live snapshot. An opening bridge must become ready within two
minutes, unless it is waiting on an SSO login, and the host must then identify itself within five seconds. Failed openings
close their scopes before a fallback or retry; the first board must match that identity.

| Crate or file                          | What it owns                                                                                                                                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol/src/generated.rs`            | The Rust types of the RPCs spoken (`flock`, `syncNow`, `terminal`, `terminalSend`, `say`, `runDetail`, `runFile`), generated; never edited by hand                                                                                           |
| `protocol/src/rpc.rs`                  | Effect RPC's envelope (Request, Chunk, Exit, Ack, Interrupt) and Desktop's `Hello`, written by hand                                                                                                                                          |
| `protocol/src/client.rs`               | The NDJSON client: requests, streams acked chunk by chunk, interrupts, the core gone                                                                                                                                                         |
| `protocol/src/bin/roundtrip`           | Decodes and re-encodes frames through the Rust types, for `test/rune-contract.test.ts`                                                                                                                                                       |
| `board/`                               | The app, and the board in `board/src/board/`: `applyItem`'s whole fold, its phase columns, cards and Done list, alerts, actions, offers, questions, proposals                                                                                |
| `board/src/pages/about.rs`             | A Project's About page: its description folded when long, edited in place, and the Project chat's proposed changes to it                                                                                                                     |
| `board/src/pages/project_artefacts.rs` | A Project's artefacts on its About: attached by drop, link or Attach…, previewed with the record's preview (`Shelf::About`), removed with an Undo, and referenced from the description as `artefact:<id>`                                    |
| `board/src/pages/settings/`            | Settings: the Flock's settings, each checked by the core, Record timing, Connections and their tokens, About                                                                                                                                 |
| `board/src/record/`                    | An open Run's record: its tabs, the Diff tab and review comments, evidence, acting through `act`                                                                                                                                             |
| `board/src/flow/`                      | The Flow map's actions, next move and inspector, ported from Desktop's `flow-actions.ts` and `flow-inspector.ts`                                                                                                                             |
| `board/src/updates.rs`                 | Desktop's own update for the whole app: `updates` heard from the start, the ready notice at the sidebar's foot, Restart now and Later                                                                                                        |
| `protocol/src/core.rs`                 | Starts Desktop's main process as the core, for the app and the recorders                                                                                                                                                                     |
| `theme/`                               | Collie's palette over OpenCode's kit for the board and chat: paper and ink surfaces, an iris accent that lightens under the pointer, a hue per state, the official embedded Collie tile, dialogs on the raised surface, an AA and a hue test |
| `chat/`                                | The Flock chat: its state, pane, AG-UI reducer, markdown policy, highlighter and file dialog                                                                                                                                                 |
| `terminal/`                            | Go to pane's terminal: the VT state, a renderer drawn as Ghostty draws, input as `terminal-input` maps it, settled resizes                                                                                                                   |
| `ghostty-sys/`                         | Builds libghostty-vt from `vendor/ghostty` with Zig and binds its C API with bindgen                                                                                                                                                         |
| `vendor/ghostty`                       | Ghostty, a submodule at one pinned commit                                                                                                                                                                                                    |
| `src/bun/`                             | The TypeScript core: reaches Machines through `collie bridge`, keeps the Flock chat and settings, serves `DesktopRpcs`                                                                                                                       |
| `src/shared/`                          | RPC schemas, models and decision logic the core and `tools/rune-types.ts` share                                                                                                                                                              |
| `test/`                                | Tests of the shared logic; the core's behaviour is covered by `test/desktop-*.test.ts` and `test/flock-*.test.ts` at the root                                                                                                                |
| `core/`                                | The native stdio platform adapter imported by the TypeScript core                                                                                                                                                                            |
| `fixtures/`                            | The test Flock and NDJSON transcripts of Effect's own client and server, written by `tools/rune.fixture.ts`                                                                                                                                  |
| `fixtures/terminal/`                   | `terminal` streams recorded by `core/record-terminal.ts`                                                                                                                                                                                     |
| `fixtures/chat/`                       | `say` streams recorded by `chat/src/bin/record-say.rs`                                                                                                                                                                                       |

## Machine connections

The board, record and chat bridges share one connection lifetime. An exit, socket read/write
failure or RPC transport failure on any of them retires all three, including when the board
is still streaming. Their scopes close before reconnecting, with backoff capped at 60 seconds;
removing a route or closing Desktop stops its reconnects. Sync now also renews a same-version
connection. `test/desktop-channel-lifecycle.test.ts` exercises this with isolated stdio bridges.

Core's machine list is read at startup and then followed: a list core could not be asked
for — Desktop started before core, say — is read again with backoff until it answers, and
every fifteen seconds once it does, so a Machine added to core while Desktop runs is routed
without a restart. A Machine Desktop already routes is never opened twice. While the list
cannot be read, each paired Machine that has no route is listed as out of reach, and the
row goes once core is read again or does not list it. `test/desktop-roster.test.ts` holds
this, and `rosterFollowed` in `src/bun/machine.ts` is where it lives.

A defect stays where it happened. Desktop's core and every host serve their RPCs through
`rpcServer` in `src/rpc-server.ts`, so a call that dies fails alone and the caller's other
calls go on; Effect's default would fail every open call with it. A Machine whose board dies
is listed as out of reach in the defect's words and reconnected with the usual backoff, while
the other Machines stay live, and a board that cannot be saved leaves the others saving.
`test/rpc-server.test.ts` refuses an RPC server built any other way; `test/desktop-view.test.ts`,
`test/desktop-local.test.ts` and `test/desktop-saved.test.ts` hold the rest.

A transport failure does not establish a version mismatch. Chat names the transport failure
and reserves upgrade advice for an unknown operation or an incompatible protocol. A submitted
write cut off before its reply has an unknown outcome and is not replayed on the new connection.
An explicit `collie_do` retry takes the returned batch id as `request_id`, with the same actions;
each action keeps its original host request. Inspect the recorded result before retrying.

## Commands

The toolchain is pinned in `rust-toolchain.toml`, and Rune at one rev in `Cargo.toml`.

```sh
bun run tools/rune-types.ts --write    # regenerate protocol/src/generated.rs from today's Schemas
bun run tools/rune-types.ts --check    # fail where it differs (test/rune-types.test.ts does this)
bun run tools/rune.fixture.ts         # rewrite fixtures/ from test/support/rune.fixture.ts
bun run desktop/scripts/bundle.ts [out]   # the shipped bundle and update archive, in dist/
bun bench/desktop-start/run.ts --rune desktop/dist/build/linux-x64/collie-desktop/bin/launcher   # board_usable_ms, idle_rss_mib

git submodule update --init desktop/vendor/ghostty

cd desktop
bun run typecheck                      # the core's TypeScript
cargo test --workspace                 # client against the transcripts, the board, the terminal
cargo run --release -p collie-desktop-terminal --example throughput   # VT bytes per second
cargo run -p collie-desktop-board      # the window, with the live board of this Machine
cargo run -p collie-desktop-board -- --snap board.png --tree board.json   # headless
cargo run -p collie-desktop-board -- --script s.json --frames N --out frames/   # headless input, after the first live board
COLLIE_RUNE_SNAP_AT_START=1 cargo run -p collie-desktop-board -- --script s.json --frames N --out frames/   # the same, from the start
cargo run -p collie-desktop-board --example scenes -- --scene record --snap record.png --theme light   # the test Flock and a record, on a fake core
cargo run -p collie-desktop-board --example scenes -- --scene unsorted --size 1180x900 --snap u.png   # also unsorted-empty, unsorted-suggested, suggested, move-to-project, new-project and new-project-changed
cargo run -p collie-desktop-board --example scenes -- --scene project --size 1720x1000 --snap p.png   # a Project's page; also project-about, project-backlog (its GitHub issues), project-backlog-linear, project-backlog-unreadable, project-guidance, project-manager (its News & wakes tab), project-manager-fallback (its Agent tab, on a fallback), project-rail (its board with the Manager's rail; folded to a strip below 1440 points), and receipt (a Project Collie created)
cargo run -p collie-desktop-board --example scenes -- --scene settings-board --size 1720x1000 --snap s.png   # Settings' Board group, Suggested Projects last
cargo run -p collie-desktop-board --example scenes -- --scene cards --snap cards.png   # one card in each state the card anatomy draws
cargo run -p collie-desktop-board --example scenes -- --scene planning --snap planning.png   # a planning Task's page, on Plan & chat
cargo run -p collie-desktop-board --example scenes -- --scene plan-not-ready --snap plan.png   # its Task chat beside the plan panel; also plan-ready, plan-decision
cargo run -p collie-desktop-board --example scenes -- --scene plan-sent --snap plan-sent.png --size 1720x1000   # its plan after comments were sent, one ticket revised
cargo run -p collie-desktop-board --example scenes -- --scene review-test --snap review-test.png --size 1180x1000 --at 0.6   # Review & test: the gate, criteria, an unproved Check and the diff; `review-test-release` opens Release's warning, `review-test-tray` and `review-test-send-back` the tray and Send back (below 1400 points the form sits below the fold until `--script` taps `review-send-back`, which scrolls to it)
cargo run -p collie-desktop-board --example scenes -- --scene usage --snap usage.png --size 1180x1100   # the Usage page with one agent on a fallback
cargo run -p collie-desktop-board --example scenes -- --scene flow-parallel-waves --size 1600x1000 --snap flow.png   # the Flow design's scenarios, drawn from `tests/integration/support/flow_scenes.rs`; also flow-superseded-decision, flow-simple-linear, and the Inspector on each: flow-wave-inspector, flow-child-decision, flow-linear-live and flow-linear-checks (flow-wave-inspector's Live wave feed sits below the fold until `--script board/examples/flow-wave-feed.json --at 1.5` scrolls to it)
cargo run -p collie-desktop-chat --bin record-say -- --out x.ndjson --say 'hello'   # record a turn
cargo run -p collie-desktop-chat --bin corpus -- <dir of .md> [--png <dir>]  # the corpus table
cargo run --release -p collie-desktop-chat --example highlight-cost -- <dir of .md>
cargo run -p collie-desktop-board --example read-diff -- <installation> <run>
```

Run `bun install` at the root first. A checkout runs the core under Bun
(`COLLIE_RUNE_BUN` names another); a bundle runs its own compiled core. Collie reuses
stable Desktop's `$XDG_STATE_HOME/collie-desktop` (or `~/.local/state/collie-desktop`)
and its existing `dk.cego.collie.desktop` channel data. Tests must supply an isolated
HOME and state directory. With no GPU,
point Vulkan at lavapipe: `VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json`. On
Linux, building needs `libxkbcommon-dev` and `libwayland-dev`, and lavapipe is in
`mesa-vulkan-drivers`. Terminal fallback tests also need `fontconfig` and `fonts-noto-cjk`;
the bundled monospace font does not contain CJK glyphs. libghostty-vt needs Zig 0.17.1 (`zig` on `PATH`, or `ZIG` naming it)
and bindgen needs libclang; its first build takes about four minutes. CI's `desktop-checks` job runs the core's typecheck, `cargo fmt --check`, `cargo clippy -D
warnings`, `cargo test`, and the contract, drift and shell tests.
Ghostty honors `ZIG_LOCAL_CACHE_DIR`, which CI's Zig setup supplies and caches across runs.
Without it, the Zig cache stays in Cargo's build output directory. The build downloads
libghostty-vt's Zig packages with `curl` and `tar` into that cache's `ghostty-pkg` and passes
it as `--system`, since Zig 0.17.1 sometimes crashes fetching them itself. It also keeps its own
Zig global cache in that cache's `global` rather than `~/.cache/zig`: Zig 0.17.1 aborts unpacking
package tarballs another Zig build (a full Ghostty build, say) left in `~/.cache/zig/p`. The cost
is that compiler_rt and libc++ are built once per cache dir, not once per machine.

### New Task scenes

From `desktop/`, build once and run each scene with a private home and state directory.
The example uses a fake core and the bundled OpenCode fonts. This captures the five
states at 960×720 in light mode. Repeat with `--theme dark` and both themes at
`--size 1440x900` for the full comparison.

```sh
cargo build --locked -p collie-desktop-board --example scenes
sandbox=$(mktemp -d)
mkdir -p "$sandbox/state"
for state in empty filled pending read-refused create-refused; do
  HOME="$sandbox" XDG_STATE_HOME="$sandbox/state" XDG_RUNTIME_DIR="$sandbox" \
    target/debug/examples/scenes --scene "new-task-$state" --size 960x720 \
    --theme light --scale 1 --at 1 --snap "$sandbox/$state.png" --tree "$sandbox/$state.json"
done
```

`new-task-project` stops on the Atlas board on Studio, with Laptop as the local
Machine. To exercise either opener, use that scene with `--script` and a JSON file
containing `[{"t":0.5,"key":"new-task"}]` or `[{"t":0.5,"key":"planning-new-task"}]`.
The pending scene holds the checkout request open. The two refusals come from the
checkout read and Task creation respectively. The empty and filled scenes resolve
the unique Atlas checkout. The filled scene types a two-line goal immediately.
Use `new-task-picker` to see the scrollable list with two clones named maps.

## Implementation and historical spike notes

### What the generator could not map faithfully

The generator maps `Schema.toJsonSchemaDocument` for each spoken part. It keeps `$ref`,
`anyOf`, string `enum`s, objects, arrays and records. Each of the following does not map
faithfully:

- **`UnknownMessage`.** A Machine message whose `_tag` is none of the known ones decodes to
  `Message::UnknownMessage`. The `_tag` filter that excludes the known tags has no JSON
  Schema form, so the variant is untagged and comes last. serde tries the variants in order,
  so a known tag never reaches it.
- **Unknown fields.** The documents allow additional properties, but the Rust structs drop
  them on decode. The contract test re-encodes through Rust and compares, so a field that
  the Schemas set but the Rust types drop turns it red.
- **Numbers.** JSON Schema `integer` becomes `i64`, and the Schema's bounds are dropped.
  `Finite` becomes `f64`, which still admits NaN and infinity in Rust, though JSON can't carry them.
- **Optional and nullable fields.** These become `Option<Option<T>>`, through
  `crate::double_option`. Absent is `None`, and `null` is `Some(None)`.
- **The envelope.** Effect's `RpcMessage` is not a `DesktopRpcs` Schema, so `rpc.rs` is written by
  hand. Desktop's `Hello` frame has no Schema either; it is an interface in
  `src/shared/channel.ts`. The transcripts and the contract test check both.
- **Names.** JSON Schema has no names for inline objects, so the generator picks them:
  - a union member takes its `_tag`, else its first one-value field;
  - a struct with no such field takes a name from a fixed table (`MachineMessage`);
  - a nested struct takes the field it sits in, prefixed by its parent where that name
    is taken.

  One schema is one type, so `KnownMachine` appears once, as `LostMachine`. The name comes
  from the first place it is used.

- **Errors.** `ActionFailed` arrives as a `$ref` to `ActionFailedEncoded`. The suffix is
  dropped.
- **`void` and `never` parts** (`flock`'s payload and error) get no type. Their wire values
  are `null` and none.

### Build times and size

vm-mk: 24 cores, rustc 1.100.0, dependencies already fetched, a target directory of its own.

| Build                                        | Time    |
| -------------------------------------------- | ------- |
| clean, dev                                   | 107.2 s |
| clean, release                               | 212.5 s |
| incremental, dev (`board/src/lib.rs` edited) | 3.7 s   |
| incremental, release (the same edit)         | 36.7 s  |

The first clean dev build, which also fetched dependencies, took 112.4 s.

The release `collie-desktop-board` binary is 37,028,016 bytes; stripped, it is 27,812,136
bytes (27.8 MB).

On vm-mk, a headless debug run against the live board took 560 ms for GPU initialisation
on lavapipe. Its first frame took 387 ms. The live board was one Snapshot of 21 cards, and
12 live frames went through the Rust types and came back unchanged.

### Rune workarounds

- **Card titles.** rune-kit's `Card` title neither wraps nor truncates, and a long task name runs
  past the card. The board draws its own card, with the name as body text that wraps
  (`card` in `board/src/board/view.rs`), and the card's accessible label set by hand. Upstream
  issue: not filed, by the human's decision. The draft, with a repro and a suggested fix, is
  in the Run's `handoffs/rune-card-title-issue.md`.

### Go to pane's terminal

Selecting a Flow Step gives its detail and work to the Inspector beside the full-height
Execution Graph. The graph, details and action forms scroll independently. Below about 900
points the Inspector stacks under the graph, with the details above the work. Resizing the
window or Flock chat refits the terminal without reconnecting its pane.

The `terminal` stream brings frames from core's attach channel; `terminalSend` carries
input and resizes back over that channel. The view encodes mouse reports as input and
scrolls its own history. Each pane is its own attachment, named by a pane id that the
`terminal` stream is opened with and each `terminalSend` carries, so one pane ending leaves the
others streaming. The stream takes a Run's agent, found through the host's `focus`, or a core
terminal by name. Leaving the Agents tab closes its attachments.

**Go to pane** (`board/src/shell/panes.rs`, `open_terminal` in `record.rs`) asks for the agent at
work under its own Run, as `askedFor` does: an agent of a Run under the card's is found only
there. The pane stays on the agent it opened on while agents start and stop work; picking an
agent opens that one, and Reconnect opens the one shown again, never the agent now at work.
Choosing a Project or Board closes the record and releases its pane. Until the core says `Opened`, what is typed waits and no
size is sent, since `terminalSend` would reach the terminal shown before. Until the pane is live the header says how far
it got: Connecting, No pane, Not
connected or Disconnected with the core's reason and Reconnect; a live pane says only its agent's
status. A stream that ends without a word says so. Only a live pane draws a cursor. The pane lands at once, with no fade or glide.
Each pane has a one-line header: its agent's role, status (Working, Waiting on you, Idle, from
the board), "harness · model" from the record of the agent's own Run, followed while a drawn pane shows an agent of a Run under the card's and read again when a pane is drawn after that read ended ("default" where no model is named), its
Machine, Split, Pop out and a menu holding Reconnect. Split (`toggle_split`) draws the strip's
next agent beside the shown one, both attached (`App::terminal` and `App::beside`, each a
`Held` in `shell/panes.rs`); keys go to the pane last clicked, and closing the split keeps
that one; a dropped file goes to the pane under it (`drop_on`). Choosing an agent already drawn focuses its pane and opens nothing.
"Send to…" (`shell/send.rs`) lists the drawn panes, then each live Task chat (`TaskView.chat`)
not drawn, and pastes `<machine>:<task id> ` into the one chosen; a Task chat is opened through
`chat_about_task` first and typed into on its pane's first frame (`App::sending`),
dropped when the record or its Terminal tab is left, the pane ends, or `task_chat` does not draw it.
The quick switcher's Terminals group (`terminals` in `shell/titlebar.rs`) reads the same drawn
panes (`App::drawn_panes`) and focuses one with `App::focus_pane`; a Task chat not drawn opens
through `reach_agent` while the board carries it, else through `chat_about_task`.
Pop out (`App::pop_out`) moves a pane, still attached, into a slot of `App::popped`, which grows
as panes pop out up to `POP_OUTS` (16); a seventeenth is refused, saying so in its pane's bar. Each slot is its own Rune shared window over `App`, keyed `pane-<slot>`
(`shell::panes::window`, opened by `pop_window` in `main.rs`). Its view (`record::view::popped`),
keys and close read their slot from `Cx::window_key` and `Tx::window_key`, and the view draws the
pane in the same frame as the record does. The frame keeps the label and Machine
from the record it left, reads its status from the board, and reads harness · model from its
agent's Run, followed for it after the record closes. Leaving the record
leaves pop-outs attached. The record draws the next agent in the popped pane's place, or says
where it went with Show its window; choosing a popped-out agent's tab focuses its window, and
`attach` never opens a popped-out agent a second time. Closing the window (`pop_closed`)
releases its pane. A pop-out takes keys, and dropped and pasted files, which `give` in
`shell/files.rs` places on the pop-out's own Machine.
The header stays one line: harness and model in full, then the Machine slot, which shows where input goes (`Machine › workspace`),
cut short with the whole of it as its help. A record under 760 points (the window at 1180 with
the Flock chat open) stacks a split and puts the strip over the panes. Under 400 points (the
720-point minimum window with the chat open) the header line holds only the agent, its status
glyph and the actions. Two lines under it, inside the frame, hold the status word with where input
goes and the link's state, then harness and model (cut short first, its whole text as its help)
and the whole Machine name.
Each pane ends on its own, with its reason and Reconnect.
While nothing has focus, the window's `on_key` (`shell::on_key`) types into the shown pane, as
stable Desktop's pane takes the keys once Go to pane opens it; Tab still moves focus into the
app, and nothing is typed into a pane under a dialog. `examples/terminal-tab.rs` draws the tab
from a recording in each state (`STATE=connecting|ended|failed|nopane`, snapped with `--at 0.6`
so the recording has arrived), b1's builder and reviewer with their launches, `SPLIT=1` side by side, and `TAB=flow` draws it in a Flow Step instead.

**A Step's or Change's terminal on Flow** (`step_work`, `step_pane_identity` and `sync_pane` in
`record.rs`, `step_terminal` in `record/view.rs`): a working Step's or child Change's Terminal
part draws its active agent's pane right there, under the bar shared with the Agents tab, and
Go to pane switches to the Agents tab keeping the same pane. The live part is offered when the
Machine is reached and the card lists an active agent on that Step or Change; a finished Step
whose agent is still listed says it is over calmly and still offers Go to pane, while queued
Steps and workflow orchestrators offer neither a live pane nor inline Tell. A pane is held
exactly while it is drawn, on the Agents tab or in a Step's/Change's part, the Step's in a slot
of its own (`App::step`) so it never takes the Agents tab's choice: choosing another part, Step,
Change, tab or record gives it back. Choosing another Step or Change opens it on its own part.
The inline pane takes keys once it is focused (a click on it); unfocused, Flow's keys stay
Flow's, and the inline Tell field also keeps Flow's navigation and `1`–`5` shortcuts while
focused. Files pasted or dropped while it is shown are given to it as on the Agents tab.

**Files given to the pane** (`board/src/shell/files.rs`): a paste carrying files or an image
(Ctrl+Shift+V, or Ctrl+V while the clipboard holds them), or files dropped on the window
while the pane is shown, are staged as the chat stages its attachments, placed on the pane's
Machine by the core's `placeFiles` through its host's `upload`, and typed as one paste of
their shell-quoted paths there, without Enter. A file that fails is said in the tab's status
and the log, and nothing is typed. Drops on the chat beside it, and pastes into its focused
composer, still go to the chat. See
[ADR-0065](../docs/adr/0065-a-file-given-to-a-pane-is-placed-on-its-machine.md).

**Drawn as Ghostty draws.** The view paints each row into pixels on the CPU and shows it with
`El::pixels`; the cursor is its own image laid over the row. It follows the human's Ghostty
config (`config.rs`: `font-family`, `font-size`, colours, `palette`, `cursor-style`,
`cursor-style-blink`, `faint-opacity`) over Ghostty's own defaults, so with no config it is
JetBrains Mono Nerd Font at 12 pt (embedded, as Ghostty embeds it). Its default foreground
and background are the app's text and surface, which the view sets (`Tab::set_surface`).

- `font.rs`: the cell from the face's metrics as Ghostty's `Metrics.calc` derives it (10 by
  21 px for the default at scale 1, as Ghostty 1.3.1 measures), shaping with ligatures that
  stay in their cells, synthetic bold and italic where a family lacks them, and fallback
  faces from fontconfig sized as Ghostty sizes them (`ic_width`, then ex, cap, line height).
- `sprite.rs`: box drawing, blocks, braille and powerline drawn to the cell, as Ghostty's
  sprite font does, so lines meet across cells.
- `paint.rs`: Ghostty's linear-corrected alpha blending, faint at `faint-opacity`, single,
  double, curly, dotted and dashed underlines in SGR 58's colour, strikethrough, overline,
  inverse, invisible, selection as the cell's colours swapped, colour emoji fitted to their
  cells; block, bar, underline and the hollow block of an unfocused terminal.
- `view.rs`: a row is found by what it shows, so output that scrolls repaints only its new
  rows. The mouse goes to a program that tracks it, every button (left, middle, right,
  back, forward) as its own report over core's input channel; Shift selects past
  tracking. A drag selects by cell, a double click by word, a triple click by line
  (libghostty's selection), and Ctrl+Shift+C or the platform's copy copies it. Pastes are
  bracketed when asked, focus is reported under mode 1004, a notch scrolls three lines of
  history, a trackpad its travel, and a full-screen program gets arrows (mode 1007). Links,
  OSC 8 or written out, are underlined under the pointer and a click opens them through the
  core's `openLink`.
- The view needs the display scale: call `terminal_at(tab, lens, cx.env().scale)`.
  `examples/replay.rs` draws a fixture headlessly (`FONT=<family>` for another face), and
  `fixtures/terminal/styles.ndjson` holds every attribute and glyph class for comparing with
  Ghostty on the same bytes.

**Pins.** Ghostty is the submodule `vendor/ghostty` at `cf3a8a6594eec899fe6335465668c60f2281ce9c`,
built with Zig 0.17.1; upstream requires at least 0.17.0. `THIRD-PARTY-NOTICES` names Ghostty (MIT)
and the herdr-app code adapted (Apache-2.0): `ghostty-sys` and `terminal/src/vt.rs`.

**Recordings.** `core/record-terminal.ts` opens the core's `openTerminal` on a core terminal,
at 100 by 30, types into it, and writes each event as NDJSON. It opens the terminal directly
rather than through a Run's lookup, so a scratch terminal serves. The `ls --color` and `vim`
fixtures were recorded from Herdr 1 panes and stay as rendering cases; `core-attach` is a core
attach's first paint. `vim` stands in for `htop`, whose screen never stops changing, so its
recording never settles.

```sh
bun desktop/core/record-terminal.ts --core <core terminal> --out desktop/fixtures/terminal/core-attach.ndjson --type 'ls --color\r'
```

**Throughput.** On vm-mk (Xeon Gold 6150, 24 cores), the VT state took a 50 MiB stream, the
three recordings' frames played in turn, in 64 KiB writes, at 83 to 106 MiB/s over two runs:

```sh
cargo run --release -p collie-desktop-terminal --example throughput
# 52428800 bytes (9957 recorded, repeated) in 0.472 s: 105.9 MiB/s
```

This is evidence for the gate, not a claim of speed: the recordings are small and repeat.
The same example times painting: in a debug build, on a shared machine, a whole 200 by 60
screen at scale 2 with every row changed took 15 to 49 ms at p50 over three runs, and the
view as one line scrolls in 11 ms, since only the new row is painted.

**Translated tests.** Every case in `test/terminal-input.test.ts` and
`test/desktop-terminal-size.test.ts` has a cargo test against the Rust mapping
(`terminal/tests/input.rs`, `size.rs`, `pane.rs`). Where a case cannot mean the same in Rune:

- **xterm.js's own mouse reports.** `isMouseReport` is ported and tested, but Rune never
  types a mouse report, so the view has no use for it.
- **Right button.** Rune reports the secondary button as a press alone, so the pane gets its
  press and release together and a right-button drag is not reported
  (`terminal/tests/mouse.rs`).

The `terminal-ended` alert, the `terminal-where` label and the grid's cursor label stand in
for the screen-reader text xterm.js gives.

### Flock chat and agent markdown

The chat keeps today's transport: `say` streams AG-UI events, and Stop interrupts the stream.
`chat/src/agui.rs` folds them as TanStack AI's client does: one assistant message a turn, its
parts (text, reasoning, tool calls with their arguments and output) in the order said, and a
`RUN_ERROR` shown under the transcript. Text is drawn by rune-kit's Markdown, streaming while
the turn runs, after `policy::confined` has applied Desktop's markdown policy to its source.
Code is coloured by rune-kit's built-in lexers where they know the language, else by
`chat/src/highlight.rs`, syntect with two-face's grammars. Raw HTML keeps its words and a
`<details>` its summary; in the chat a `file:line` is code, as in today's chat.

The chat (`chat/src/chat.rs`, drawn by `chat/src/pane.rs`) reaches the core through the `Host`
trait the app implements, so `board/tests/chat.rs` drives it on the fake core. It reads
`transcript` as it opens and again on `conversationChanges` or the end of Desktop's own turn
once no reply streams; Enter queues while a reply streams and Ctrl+Enter sends now; Stop brings
the queued words back to the composer. Tool rows open to their input and ANSI-coloured output,
the chat's questions are answered in place (`answer`), harness, model (a typed id too) and effort
save through `setSettings`, earlier conversations reopen, the setup offer is answered inline, a
message copies, and the board's card rides on the next message as a chip. Whatever the core
refuses there (a choice, a reopen, the bell, an answer, a setup step, a link) is said in one
dismissible notice over the message box, and Send hands the composer its focus back. The chat
keeps the width the human chose on every page and Project; only a window too narrow to leave
the board 480 points narrows it (`fit_chat` in `board/src/shell.rs`), and the chosen width
comes back as the window widens. A card pressed in the chat's own window is
opened by the board's.
`chat/src/log.rs` draws the transcript (a run of finished tool calls folds into one "Used N
tools" line, a reply under way says "Working…" until its words or a waiting call show, and a
log scrolled up offers Jump to latest) and `chat/src/composer.rs` the message box, its choices
as menus in one row with Attach and Send. Each subscription is taken again on its own, as
`retrying` in `src/shared/retrying.ts` does: one the core ends is taken again at once and
quietly, one that fails is said once, with a countdown, until it answers. A reply whose `say`
stream ends without RUN_FINISHED or RUN_ERROR is over all the same. The header's Pop out moves the chat to its own window
(`chat/src/window.rs`, opened through `App::window`, not while a reply streams), and closing that
window puts it back beside the board. `cargo run -p collie-desktop-chat --example states --
--scene <name> --snap x.png` draws its empty, loading, tools, working, question, error,
reconnecting, popped, queued and long states on no core.

### The app's log

The app keeps its own log in `$XDG_STATE_HOME/collie-desktop/desktop.log` (else
`~/.local/state/collie-desktop/desktop.log`; `COLLIE_RUNE_LOG_DIR` moves it), kept once as
`desktop.log.1` past 1 MiB, as the core keeps `actions.log`. Each line is JSON: `at`, `area`,
`what`, a `reason` and ids, never a message's words, an answer or a file. `board/src/calls.rs`
logs every request and stream that fails, by its RPC, and every stream that ends; the chat logs
a failed turn, a refused choice and each subscription's failure, schedule, retaking and return.
Other areas call `collie_desktop_protocol::log::event(area, what, reason, ids)`.

### An open Run's record

Pressing a card, or `App::go_to_pane`, opens the Run's record and streams `runDetail` until Back;
a later record that leaves a part out keeps the last one, as Desktop's does. A card opens it
through its Task (`Record::task`), which adds the **Overview** tab first, or second after
**Plan & chat** while the Task is planned
(`board/src/record/overview.rs`): the Task's spec and Activity read once from `taskContext`,
its open decisions held in a `Sitting` and answered with the board's own questionnaire form,
its agents, its Runs and evidence read in pages from `taskRuns` (each Run named with its
installation; a Run's evidence retried alone through `artefacts`), its Changes and Reviews read
once from `taskChanges` (`src/task-changes.ts`, the same MR reads as the card), and the header's
"Run N of M" and breadcrumb. A queued Task's record has no Run and reads no `runDetail`. Another
Run opened inside the Task pushes the record left on `Records::trail`, with what it read and
chose (`Kept`) and the control that left it; Back pops it, focuses that control again and
reads nothing again, before it leaves for the board. A Task archived off the board opens the
same way from the **Archived** page (`board/src/pages/archived.rs`, `board/tests/finished.rs`),
which sends its search and Project as `q` and `project` in each Machine's `finishedTasks`,
reads a page at a time and shows them merged newest first down to the newest last Task of a
Machine with a page unread; its Restore sends `task_restore` or `project_restore` with an Undo.
Opened from there, the record keeps the `FinishedTask` (`Record::archived`) and, while no card
holds the Task, `App::record_archived` hides every control that acts on it. Large items (a
plan file, a report, a shot, each file's patch) are read from `runFile`, paged as Desktop's view
does. `board/src/flow/` ports `flow-actions.ts` and `flow-inspector.ts`: the next move, lane and
step actions, notes, questions and proposals are sent through `act` under a request id, and a
refused one says why and offers Try again with the same request. A gesture on a Machine out of
reach is still sent, marked `unsent`, so the host says so. Evidence draws images in place; a
report is confined by Desktop's CSP and opened in the browser from a file through `openLink`,
never drawn (D2 in ADR-0066); a video opens the same way. A
check's output, a kept log or a handoff note opens under its row on a press, Enter or Space,
read from `runFile` the first time, as `EvidenceText.vue` does. A record attaches its Run's pane
only while Agents is the tab shown, and leaves it as the tab is left.

The Flow tab is a full-height master-detail split: the Execution Graph on the left draws the
open Run's Steps down a vertical phase spine, its parallel Change runs in Wave swimlanes under
their workflow Step and genuine earlier standalone Runs in an expandable history rail, under a
pinned control bar, conditional attention strip and standalone Run overflow menu; the Inspector
on the right draws the selected Step or Change summary and work. Below about 900 points the
Inspector stacks under the graph. `board/src/flow/model.rs` owns rollup, filter, density, Wave,
history and keyboard state, and `board/tests/integration/flow_shell.rs` drives the shell
headless. Each Step state draws its own shape in `board/src/flow/glyph.rs` (`shape`), so it
reads without its hue, and is said in words of its own (`word`), as each swimlane's name is;
`board/tests/integration/flow_glyph.rs` holds both, the marks' contrast in Ink and Paper, and
the names and fit of every control in the design's three scenarios.

A workflow fan-out Step selected in the graph gets the orchestrator Inspector: an open form or
command row when present, a Needs-attention rollup, a per-Wave Progress matrix of Change rows
showing each Change's active step with segmented micro-step bars and MR/elapsed/model fields,
and a read-only Live wave feed sorted oldest to newest by each event's own timestamp: parent
and Change start/finish, micro-step transitions, Change heartbeat and attention at their
recorded event times, MR activity at its read time, check completions from the parent Step and
each Change run, and queued-Wave notes, with undated events (including an untimed heartbeat or
attention) last without a time and queued micro-steps omitted; matrix rows and segments select
their Change or micro-step. Selecting a
Change or micro-step, including a queued Change with no Run yet, keeps the parent Execution
Graph mounted and renders its breadcrumb and summary at once, hydrating the scoped child
`runDetail` when one exists.
Breadcrumbs (`Change runs › Wave 1 › <change> › <step>`) return to the orchestrator. Open
Decisions and Proposals render inline only on a current writable Run: options show their
subtitle and detail, free-text Decisions accept typed words, drafts bind to the Run and
question so a replacement question clears them, Submit stays disabled until a choice or words
exist, and Confirm/Decline dispatch through host `act`; archived Tasks and read-only earlier
Runs hide inline writes, note controls, actions, Tell and Discuss, while an offline snapshot of
a current Run hides writes, note controls, actions and Tell but keeps Discuss in Flock chat.
The Step and Change work parts offer Terminal, Checks (status,
duration and inline failure output read from `runFile`), Slices (only the checked item takes the
verdict and its check name), Rounds (duration only when every check is timed), Outputs
(artefacts and merge request) and Log; `flow_parts` never offers Why, so a failed Step with
checks opens Checks (or Terminal when it has a listed live agent), an ordinary Step with a log
opens Log, and Why appears only when no other part is offered. The Terminal part
attaches the live core terminal to the active agent of the parent Step or child Change, with
inline Tell (`Deliver`) only on an active agent Step or Change whose Run lists a live agent
(and only the Step's named agent when it names one), Go to pane, and Discuss in Flock chat
scoping the chat to the selected Task, Run and breadcrumb context while leaving a closed chat
closed until asked. Checks are the Flow's `flow_parts`/`flow_default_part` views in
`board/src/flow/inspector.rs`; pause checkpoints dispatch `Control` hold/release with `before`
(and graph badges, including the queued Wave header's Pause before Wave N / Disarm control),
notes attach, edit by withdrawing then delivering, withdraw and show pending versus delivered
with Edit/Withdraw only while pending, and host-offered Retry/Resume/Hold/Stop actions stay
surfaced. `board/tests/integration/flow_inspector.rs` drives the orchestrator, child drill-in,
inline decisions/proposals, terminal/Tell/chat handoff, checks, slices/rounds/outputs/log, notes
and checkpoints headless against the fake core; `flow_child.rs`, `flow_terminal.rs` and
`flow_shell.rs` cover child reads, panes and the shell the same way.

A Step's open questions are answered one at a time,
"Question k of n", each its own `Answer`. A question the board also has is answered through the
board's questionnaire, as `FlowDecision.vue` does: Hold the Run among its options, words for the
agent instead, a status line, and the next question once the host takes the answer. Its Start asks the Run what it `offers` now and sends
`Invoke` with validated inputs, as the board's offers dialog does. Both use
`board/src/board/offer_form.rs` for typed controls, defaults, help, and field errors.
An offer's confirmation waits for its named button even when it takes no inputs.

The Diff tab reads each file's patch (`diff:<path>`) and parses it with rune-kit's
`diff::parse`: only an open file's, four at a time, so a big file is read once it is opened; a
file the Run has not changed again keeps its patch when the diff is read again, and coming back
to the tab brings back the file read last. A tree beside it folds by folder, filters and goes to a
file; a file ticked Viewed collapses and stays ticked while its patch is unchanged. It shows unified or split. A press on a line
number selects it, a drag or Shift-press extends it, and a comment box opens under the lines,
focused. A press on a line's code dragged over other lines chooses them too, highlighted as it
goes, on the side it began on (as the file is now, unless the line was removed): the Diff tab
finds the line under the pointer by the key rune-kit gives its row (`review::lines_at`). A drag
on the code is about lines, so its text is selected by a double or triple click. A span selected
in the plan opens a box too. Enter or Comment saves a draft, shown under
its lines, where it is edited or removed; Escape, Cancel, leaving the tab or file, or a press
elsewhere with nothing typed closes the box. The drafts are sent as one Delivery, in the text
`review-comments.ts` composes (ADR-0051), and cleared once the host takes it.
`board/tests/record.rs`, `record_view.rs`, `comments.rs`, `evidence.rs` and `questions.rs` drive
this against the fake core;
nothing there acts on a live core.

**Recordings.** `record-say` asks the spike core's `say` and writes each event as NDJSON. The
fixtures are a plain reply with a table and code, a tool call, a run error (an attachment the
core no longer has), a turn cancelled after five deltas, and two turns. They came from vm-mk
with mk's Claude login.

```sh
cargo run -p collie-desktop-chat --bin record-say -- --out fixtures/chat/say-cancel.ndjson --cancel-after 5 --say 'Use no tools. Write about 400 words on the history of herding dogs.'
cargo run -p collie-desktop-chat --bin record-say -- --out x.ndjson --attach missing-attachment --say 'Read it'
```

**What rune-kit's Markdown cannot hold.** Every case in `test/markdown.test.ts`,
`review-comments.test.ts` and the AG-UI reducer has a cargo test in `chat/tests/`. Where a
case cannot mean the same:

- **Raw HTML.** rune-kit drops HTML events, so no element can keep a style, a popover or a
  command; the four element cases hold for that reason, not by a filter. An HTML block is
  dropped with its text: `<details><summary>` loses its summary and shows its body open.
- **Components.** comark's `::name{…}` components are literal text, so the "no attribute keeps
  a script URL" case is shown on such text.
- **A diff range with no side.** rune-kit's `LineRef` always has a side, so that case is
  "nothing selected is no anchor".
- **Code over 128 KiB.** rune-kit's `Highlighter` cuts every block to 128 KiB and 32,768
  coloured ranges, whichever function is plugged in. `syntect` colours a 160 KiB block to its
  end when called directly (`chat/tests/highlight.rs`); in Markdown the rest is plain.
- **Images** draw their alt text.

**Corpus.** Two corpora of real Run agent messages, each rendered under both highlighters to
PNG at 960 by 2400 (the Run's evidence).

The checked-in one, `fixtures/corpus/`, is 40 pull request descriptions that Collie Runs
wrote for this repository, the same words as each Run's `mr-description.md` or
`pr-description.md`. They are public already, so checking them in discloses nothing new;
`sources.json` names each pull request. `chat/tests/corpus.rs` checks there are at least 30
and that this table is what `corpus` counts over them:

40 messages; largest code block 615 bytes.

| Construct   | rune-kit highlighter           | syntect + two-face | Occurrences | Messages |
| ----------- | ------------------------------ | ------------------ | ----------- | -------- |
| code `text` | plain                          | plain              | 1           | 1        |
| raw HTML    | dropped, block content with it | same               | 41          | 11       |

Most of that HTML is placeholders written outside backticks, such as
`'dial-back to <peer> failed'`: CommonMark reads `<peer>` as an element, and rune-kit draws
"dial-back to failed". Two messages fold their assumptions in `<details>`, which loses its
summary and shows its body open.

The other, 37 messages from Run artefacts on vm-mk (plans, handoffs, reviews, MR descriptions),
secrets scrubbed, describes internal repositories, so it stays in the Run's evidence on the
human's answer. Its count:

| Construct         | rune-kit highlighter           | syntect + two-face | Occurrences | Messages |
| ----------------- | ------------------------------ | ------------------ | ----------- | -------- |
| raw HTML          | dropped, block content with it | same               | 13          | 4        |
| image             | its alt text only              | same               | 8           | 2        |
| code `markdown`   | plain                          | coloured           | 2           | 1        |
| code `powershell` | plain                          | plain              | 2           | 2        |
| code `vue`        | plain                          | coloured           | 1           | 1        |

Across both, tables, task lists, the four Mermaid diagrams and the TypeScript, shell and JSON
blocks drew. No message had footnotes, math, GFM alerts or a block over 32 KiB; the largest was
1,332 bytes. This count was taken on Rune 781e2b6d, whose 13 hand-written scanners left
`markdown` and `vue` plain. Rune 631e8a67's lexers know both.

**Highlighter cost.** On vm-mk, release build, best of five, the whole block, on Rune 781e2b6d
when rune-kit cut a block at 32 KiB (`chat/examples/highlight-cost.rs` now times the 128 KiB cut):

| Highlighter        | Largest corpus block (`ts`, 1,332 B) | 10,000 lines (`ts`, 735,560 B) | Its first 32 KiB |
| ------------------ | ------------------------------------ | ------------------------------ | ---------------- |
| rune-kit built-in  | 0.02 ms                              | 0.60 ms (stops at 32 KiB)      | 0.67 ms          |
| syntect + two-face | 67 ms                                | 25.0 s                         | 1.2 s            |

syntect runs on fancy-regex here (no C dependency); its TypeScript grammar is the slow part.
rune-kit caches each block's colours, but the first draw of a 32 KiB block would hold the view's
thread for about a second. This is evidence for the gate, not a claim of speed.

### Notifications, files in, scale and accessibility

**Notifications.** The main process still decides when to notify. The stdio stand-in's
`Utils.showNotification` writes a `Notify` line beside Effect's frames, and the client hands
each one to `Client::notices()`. `board/src/notify.rs` posts it: on Linux through
`org.freedesktop.Notifications` on the session bus (zbus), on macOS through rune-mac's
Notification Center, which posts only from a bundled, signed app. A click brings the window
forward, with the activation token the notification server sent where there is one, which
a Wayland compositor asks for before it lets a window take focus. `test/rune-shell.test.ts` checks a notification reaches the Rust
side once; `board/tests/notify.rs` checks it is posted and a click raises the window.

**Files in.** The chat's Attach button, a paste into the composer and a drop on the chat each
call `stagePaths` with the same paths, held to `attachments.ts`'s caps, and what it copies in
rides on the next turn. A paste takes the clipboard's file list, or text that is only `file://`
URIs; a pasted image goes to `stage` in parts, with a copy scaled to 2000 points, under a key
from `attachments::transfer_key`, since the core refuses any key but `[\w-]+`. An empty paste
asks `clipboardFiles`, though Rune skips a paste the platform read nothing from, and the
stand-in's `Utils` reads no clipboard, so under Rune it finds none. Attach opens `chat/src/dialog.rs`, which picks several files (the XDG
portal on Linux, rfd on macOS); the core's own dialog answers nothing under Rune. winit 0.30
reports no file drops on Wayland, so there Attach's help says to attach or paste instead.

**Scale.** Rune draws at `winit::Window::scale_factor()`, read when the window opens and at
every resize or scale change. On a Wayland session the spike is a native Wayland client, and
winit 0.30.13 implements `wp_fractional_scale_v1`, so that is each monitor's own scale,
fractions included. `src/shared/scale.ts` and ADR-0047's hyprctl correction exist
because the old shell's XWayland client is left unscaled by Hyprland. Rune is a native Wayland
client, so the rule is not ported. Each case of `test/desktop-scale.test.ts`:

| Case                                                                           | In the spike                                                                      |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| on one monitor, Desktop's window is on it                                      | the compositor gives the surface its monitor's scale                              |
| two monitors at different scales                                               | the preferred scale changes as the window moves, and Rune lays out again          |
| an XWayland client Desktop does not know, found by pid                         | no XWayland client to find                                                        |
| no client, or not Hyprland: the scale is unknown and says why                  | any compositor with `wp_fractional_scale_v1` gives it; without it, a whole number |
| zoom = Zoom × monitor scale ÷ rendered scale, 25 % to 400 %                    | the second factor is always 1; Zoom has no Rune API (below)                       |
| Settings says how Desktop is drawn, or why the scale is unknown, or a mismatch | nothing to correct, so nothing to explain; Settings is not ported                 |

Zoom has no counterpart: Rune has no app-level UI scale, and `El::scale` draws larger without
laying out larger. The draft upstream issue is in the Run's handoffs (`rune-platform-issues.md`).

**Accessibility.** `board/tests/a11y.rs` builds the board, the Flow map from
`fixtures/flows.json` (Desktop's Flow test case) and the chat headless, and reads Rune's
AccessKit tree. A card is a button named for its task. A Flow node is a button named as
`nodeName` names it ("Build, running, Slice 4 of 6"), in a group named for its row, in a group
named "Flow". The chat's messages are a log named "Flock chat". The Flow map is one Tab stop,
on the current Step; arrows, Home and End move as `flowKey` does, Enter chooses. The changes
`flowAnnouncements` names are said through a polite live region. `board/src/flow.rs` ports
`flowRows`, `nodeName`, `flowAnnouncements` and `flowKey` for this. In the app, pressing a card reads its Run's
record (`runDetail`) and the Flow map follows that record's Flow, above the pane and on the board
after Back, until another card is pressed. Rune has no
`aria-current`, so the current Step is only drawn differently.

### Machines, Workflows, Schedules, Usage and the Standing setup

`board/src/pages/` ports Desktop's Machines page (`flock.rs` folds `flock` as `applyItem` does,
`in_sync.rs`, `cleanup.rs`, `onboard.rs`, Add Machine; its header says how many Machines it
reaches before whether they are In sync), the Workflows page (a list of what this computer's
host read, filtered by name, each name wrapped rather than cut; a definition read under a ruled header with each
Input a typed row, its JSON Schema and metadata folded, its Offers and, beside them where they fit, the Connections it uses,
and Start a Run…, which opens the start dialog and leaves Task placement to the host), Schedules (each
Machine's in its own section, next and last on this computer's clock, each row's own actions,
Move to…, and New Schedule, the first prefilled form: one line, a quieter line saying where its values came from, one confirm, and `common::prefilled`'s
"Change…" over the fields; read again whenever the live Machines change, through an `on_layout` marker keyed by
them), Archived (`archived.rs`: archived Tasks and Projects, above), and Usage (one section per Subscription account, ADR-0049; a thread asks again every
minute while the app holds the page, as `useUsage` does). Settings draws each Machine's own as
a table from `flock`'s `OwnRead`s, its controls in one 260 pt column, and Help me write it on
the Standing direction. An onboarding, or Linear's setup job, shows over whichever page is open:
`standing::view` draws its dialog. `clock.rs` reads ISO times and the local zone without a date
crate. `board/src/standing.rs` is the Standing setup's offer, consent dialog and choice.
`board/tests/{machines,schedules,usage,workflows,settings,standing}.rs` drive them through the
fake core. Zoom is not offered: Rune draws at the monitor's own scale and has no app-wide zoom
for the setting to change.

### Scrolling

A scroll runs no view: `chat/src/glide.rs`'s `smooth` makes a notched mouse wheel's steps glide
(`on_wheel` and `scroll_to_with`, `live_only`) while a touchpad still scrolls 1:1, and
`board/src/quiet.rs` holds the core's changes while such a viewport moves and stops building a
closed chat once its close has played. Handlers that hear every scroll frame commit only on a
real change. `board/tests/scroll.rs` and `chat/tests/glide.rs` hold it. rune-kit's Diff keeps
its own viewport, so its rows scroll unsmoothed and a commit can land on them.

### Desktop's marks

The shell takes the marks Desktop's view takes (`desktopTiming`, ticket 01), ported in
`board/src/timing.rs`, and hands each to the core's `recordMark`, which writes it to
`record-timing.log` while Record timing is on. `App::on_frame_drawn` reads the board after
each presented frame: `board-usable` at the first frame with cards; `terminal-key` when a key
was sent to the pane and `terminal-drawn` at the frame after its output; `chat-chunk` when a
live turn's event arrives and `chat-drawn` at the frame that draws it; `frame` for each frame
while the Diff tab's rows move. rune-kit's Diff reports no scrolling, so a move of its rows
stands for one. The log is under the core's own state,
`$XDG_STATE_HOME/collie-desktop/`, and
`bench/desktop-start/run.ts --rune` reads it there; the summariser reads it as it reads
Desktop's.

### Measuring Desktop's start

`bench/desktop-start/run.ts --rune <bundle>/bin/launcher` measures an isolated
native bundle's board-ready time and process-tree RSS. On macOS, pass the bundle's
`Contents/MacOS/launcher`. Measurements from the earlier webview and Rune spike
remain historical observations, not results for the cutover build.

### Bundle and direct cutover

`bun run desktop/scripts/bundle.ts` builds the only released desktop app.
CI and the release pipeline share `rune-bundle.yml`; required CI includes the
native build, Rust tests and protocol checks.

Linux carries `collie-desktop/bin/{launcher,collie-core}` and `Resources/version.json`.
The installer places it at the existing stable channel's `app/` and keeps the
`collie-desktop.desktop` launcher. macOS carries `collie-desktop.app`, whose displayed
name is Collie, with `Contents/MacOS/{launcher,collie-core}`. Both retain
`dk.cego.collie.desktop`. The legacy filenames preserve automatic update compatibility.
Settings, connection credentials and chat state remain where the core reads them.

`stable-<os>-<arch>-update.json` and the signed update archive replace the old app
through its existing updater. A native install/uninstall helper from signed release
0.132.2 is retained because the old updater validates it before swapping bundles.
No webview, CEF or Electrobun UI runtime travels with it. Linux Setup and macOS DMG
assets keep the names read by `install-desktop.sh`.

The core checks and verifies updates and the shell says a ready one at the sidebar's foot. On
Restart now the core stages the tar, signature and requested identity, then asks the
shell to restart, and answers the restart as accepted. The shell stops its core, re-executes, verifies the
archive again, checks metadata and runnable files, and atomically exchanges bundles.
An installation lock serializes launches; one waiting through an update re-executes
the installed shell too. A refused update leaves the current app in place and is not
retried at each launch.
Mac signing uses the existing Apple release secrets, notarizing and stapling when
credentials are available; `tools/verify-mac-app.sh` verifies built and archived apps.

The cutover decision and verification scope are in
[the ADR](../docs/adr/0067-collie-replaces-the-webview-desktop-in-place.md).

Historical spike Sizes on vm-mk (Linux x64):

| What                                   | Bytes       |
| -------------------------------------- | ----------- |
| bundle directory                       | 163,026,969 |
| `collie-core` (`bun build --compile`)  | 113,416,368 |
| shell, as built                        | 49,574,576  |
| shell, stripped                        | 37,810,512  |
| update archive (`.tar.zst`)            | 67,880,526  |
| Electrobun's update archive, for scale | 193,154,969 |
| Electrobun's `Setup.tar.gz`            | 194,472,586 |

On an X11 session the shell loads `libxkbcommon-x11.so` at start (winit through
`xkbcommon-dl`), and panics where it is missing, as on vm-mk under Xvfb. `install-desktop.sh` would
need to check for it.

### Retained video

The Artefacts record plays retained MP4/H.264/AAC files through Rune on macOS and
GStreamer on Linux. Decoder and handler tests are described in
[the material guide](../docs/artefacts.md#evidence-by-layer). Linux builds need
`libgstreamer1.0-dev` and `libgstreamer-plugins-base1.0-dev`; runtime packages are
`gstreamer1.0-plugins-base`, `gstreamer1.0-plugins-good`, `gstreamer1.0-alsa`, and
`gstreamer1.0-libav`. CI declares them explicitly. The bundle includes its plugin and
library closure, scanner, and distribution copyright notices. It does not depend on
the developer's multimedia packages being present on the installed computer.

The decoder fixture is `fixtures/artefact-video.mp4`: two seconds, 64 by 48 pixels,
four frames per second, H.264 baseline with an AAC audio track. It was generated with:

```sh
ffmpeg -f lavfi -i 'testsrc2=size=64x48:rate=4:duration=2' \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=2' \
  -c:v libx264 -profile:v baseline -pix_fmt yuv420p -c:a aac \
  -shortest -movflags +faststart fixtures/artefact-video.mp4
```

The fixture is generated test material. Live visual, accessibility, and audible playback
observations on both platforms remain pending until recorded against a revision.
