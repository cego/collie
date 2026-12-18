import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { HostRefused } from "../src/board-model";
import type { Declaration } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { grepFiles } from "../src/host-files";
import { stringifyJson } from "../src/json";
import { platformLayer } from "../src/platform";
import { stopHost } from "./support/host";
import { proves } from "./support/world";

const reasonOf = (error: { readonly _tag: string }) =>
  Schema.is(HostRefused)(error) ? error.reason : `not a refusal: ${stringifyJson(error)}`;

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const nonDesktopDoors: ReadonlyArray<Declaration> = [
  { frontDoor: "chat", conversation: "flock@mk-pc", said: "touch sessions" },
  { frontDoor: "agent", from: { agent: "build-1" } },
  { frontDoor: "cli" },
  { frontDoor: "board" },
];

test("writeFile, editFile and artefactRegister refuse SESSION_STORES for non-desktop doors while desktop keeps access", () =>
  proves(
    "collie-session-boundaries-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sessionDir = `${world.home}/.claude/projects/-home-u-shop`;
        const sessionFile = `${sessionDir}/session.jsonl`;
        yield* fs.makeDirectory(sessionDir, { recursive: true });
        yield* fs.writeFileString(sessionFile, '{"text":"original"}\n');

        const sessionLink = `${world.project}/session-link.jsonl`;
        const danglingSession = `${world.project}/session-dangling.jsonl`;
        const danglingTarget = `${sessionDir}/planted.jsonl`;
        yield* fs.symlink(sessionFile, sessionLink);
        yield* fs.symlink(danglingTarget, danglingSession);

        yield* fs.makeDirectory(`${world.state}/agents`, { recursive: true });
        yield* fs.writeFileString(
          `${world.state}/agents/test.json`,
          stringifyJson([
            {
              role: "implementer",
              agent: "build-1",
              paneId: "p-1",
              workspaceId: null,
              runId: "run-1",
              workflow: "plain",
              at: "2026-11-04T09:00:00.000Z",
            },
          ]),
        );

        const desktop = yield* connect(world.state, { hostEnv: { HOME: world.home } });
        yield* desktop.declare({ frontDoor: "desktop" });

        const { runId } = yield* desktop.start({
          project: world.project,
          id: "plain",
          request: "start-session-test",
          input: { note: "sessions" },
        });

        for (const [index, declaration] of nonDesktopDoors.entries()) {
          const client = yield* connect(world.state);
          yield* client.declare(declaration);
          for (const target of [sessionFile, sessionLink, danglingSession]) {
            const writeRefused = yield* client
              .writeFile({
                path: target,
                content: "tampered",
                request: `w-${index}-${target}`,
              })
              .pipe(Effect.flip);
            expect(reasonOf(writeRefused)).toContain("Read my messages");
          }
          for (const target of [sessionFile, sessionLink]) {
            const editRefused = yield* client
              .editFile({
                path: target,
                oldString: "original",
                newString: "tampered",
                request: `e-${index}-${target}`,
              })
              .pipe(Effect.flip);
            expect(reasonOf(editRefused)).toContain("Read my messages");

            const regRefused = yield* client
              .artefactRegister({
                runId,
                path: target,
                request: `a-${index}-${target}`,
              })
              .pipe(Effect.flip);
            expect(reasonOf(regRefused)).toContain("Read my messages");
          }
        }

        expect(yield* fs.readFileString(sessionFile)).toBe('{"text":"original"}\n');
        expect(yield* fs.exists(danglingTarget)).toBe(false);

        const edited = yield* desktop.editFile({
          path: sessionFile,
          oldString: "original",
          newString: "updated-by-desktop",
          request: "desktop-edit",
        });
        expect(edited).toEqual({ path: sessionFile, replaced: 1 });
        expect(yield* fs.readFileString(sessionFile)).toContain("updated-by-desktop");

        const desktopNote = `${sessionDir}/desktop-note.jsonl`;
        yield* desktop.writeFile({
          path: desktopNote,
          content: '{"from":"desktop"}\n',
          request: "desktop-write",
        });
        expect(yield* fs.readFileString(desktopNote)).toBe('{"from":"desktop"}\n');

        const registered = yield* desktop.artefactRegister({
          runId,
          path: sessionFile,
          request: "desktop-register",
        });
        expect(registered.item.id).toBeTruthy();

        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["plain.workflow.ts"],
  ));

test("file and artefact RPCs refuse stateDir secrets and foreign Runs while artefactRegister permits uploads and owning Run files", () =>
  proves(
    "collie-state-boundaries-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* connect(world.state, { hostEnv: { HOME: world.home } });
        const chat = yield* frontDoor(socketOf(world.state));
        yield* chat.declare({
          frontDoor: "chat",
          conversation: "flock@mk-pc",
          said: "check boundaries",
        });
        const desktop = yield* frontDoor(socketOf(world.state));
        yield* desktop.declare({ frontDoor: "desktop" });

        const { runId: ownRun } = yield* desktop.start({
          project: world.project,
          id: "plain",
          request: "start-own",
          input: { note: "own" },
        });
        const { runId: otherRun } = yield* desktop.start({
          project: world.project,
          id: "plain",
          request: "start-other",
          input: { note: "other" },
        });

        const peersJson = `${world.state}/peers.json`;
        const peerKey = `${world.state}/peer-key.pem`;
        const hostDb = `${world.state}/host.db`;
        const sshDir = `${world.state}/ssh`;
        const sshFile = `${sshDir}/mux-control`;
        const otherRunDir = `${world.state}/runs/${otherRun}`;
        const otherRunFile = `${otherRunDir}/handoffs/private.md`;

        yield* fs.writeFileString(peersJson, '{"token":"SECRET_PEERS"}\n');
        yield* fs.writeFileString(peerKey, "-----BEGIN PRIVATE KEY-----\nSECRET_KEY\n");
        yield* fs.makeDirectory(sshDir, { recursive: true });
        yield* fs.writeFileString(sshFile, "SECRET_SSH\n");
        yield* fs.makeDirectory(`${otherRunDir}/handoffs`, { recursive: true });
        yield* fs.writeFileString(otherRunFile, "SECRET_OTHER_RUN\n");

        const linkPeers = `${world.project}/link-peers.json`;
        const linkOther = `${world.project}/link-other.md`;
        const linkSshDir = `${world.project}/link-ssh`;
        const danglingKey = `${world.project}/dangling-ssh-key`;
        const danglingTarget = `${sshDir}/planted-key`;
        yield* fs.symlink(peersJson, linkPeers);
        yield* fs.symlink(otherRunFile, linkOther);
        yield* fs.symlink(sshDir, linkSshDir);
        yield* fs.symlink(danglingTarget, danglingKey);

        const ownRunDir = `${world.state}/runs/${ownRun}`;
        for (const sub of ["handoffs", "evidence", "plan"]) {
          yield* fs.makeDirectory(`${ownRunDir}/${sub}`, { recursive: true });
        }
        const ownEscapePeers = `${ownRunDir}/handoffs/escape-peers.json`;
        const ownEscapeOther = `${ownRunDir}/handoffs/escape-other.md`;
        yield* fs.symlink(peersJson, ownEscapePeers);
        yield* fs.symlink(otherRunFile, ownEscapeOther);

        const secretFiles = [
          peersJson,
          peerKey,
          hostDb,
          sshFile,
          otherRunFile,
          linkPeers,
          linkOther,
        ];
        const secretDirs = [world.state, sshDir, otherRunDir, linkSshDir];

        for (const [doorIndex, door] of [chat, desktop].entries()) {
          for (const file of secretFiles) {
            expect(reasonOf(yield* door.readFile({ path: file }).pipe(Effect.flip))).toContain(
              "state directory",
            );
            expect(
              reasonOf(
                yield* door
                  .writeFile({ path: file, content: "x", request: `w-${doorIndex}-${file}` })
                  .pipe(Effect.flip),
              ),
            ).toContain("state directory");
            expect(
              reasonOf(
                yield* door
                  .editFile({
                    path: file,
                    oldString: "SECRET",
                    newString: "NO",
                    request: `e-${doorIndex}-${file}`,
                  })
                  .pipe(Effect.flip),
              ),
            ).toContain("state directory");
            expect(
              reasonOf(yield* door.grep({ pattern: "SECRET", path: file }).pipe(Effect.flip)),
            ).toContain("state directory");
            expect(
              reasonOf(
                yield* door
                  .artefactRegister({
                    runId: ownRun,
                    path: file,
                    request: `a-${doorIndex}-${file}`,
                  })
                  .pipe(Effect.flip),
              ),
            ).toContain("state directory");
          }

          expect(
            reasonOf(
              yield* door
                .writeFile({ path: danglingKey, content: "x", request: `wd-${doorIndex}` })
                .pipe(Effect.flip),
            ),
          ).toContain("state directory");
          expect(yield* fs.exists(danglingTarget)).toBe(false);

          for (const dir of secretDirs) {
            expect(
              reasonOf(yield* door.glob({ pattern: "**/*", path: dir }).pipe(Effect.flip)),
            ).toContain("state directory");
            expect(
              reasonOf(yield* door.grep({ pattern: "SECRET", path: dir }).pipe(Effect.flip)),
            ).toContain("state directory");
          }

          for (const escape of [ownEscapePeers, ownEscapeOther]) {
            expect(
              reasonOf(
                yield* door
                  .artefactRegister({
                    runId: ownRun,
                    path: escape,
                    request: `esc-${doorIndex}-${escape}`,
                  })
                  .pipe(Effect.flip),
              ),
            ).toContain("state directory");
          }
        }

        const uploadBytes = new TextEncoder().encode("uploaded artefact");
        const uploaded = yield* desktop.upload({
          name: "shot.png",
          size: uploadBytes.length,
          sha256: sha256(uploadBytes),
          offset: 0,
          content: base64(uploadBytes),
        });
        expect(uploaded.path).toBeTruthy();
        const fromUpload = yield* desktop.artefactRegister({
          runId: ownRun,
          path: uploaded.path!,
          request: "reg-upload",
        });
        expect(fromUpload.item.size).toBe(uploadBytes.length);

        for (const [name, rel] of [
          ["handoff", "handoffs/report.md"],
          ["evidence", "evidence/proof.txt"],
          ["plan", "plan/SPEC.md"],
        ] as const) {
          const ownFile = `${ownRunDir}/${rel}`;
          yield* fs.writeFileString(ownFile, `own ${name}\n`);
          const reg = yield* chat.artefactRegister({
            runId: ownRun,
            path: ownFile,
            request: `reg-own-${name}`,
          });
          expect(reg.item.size).toBeGreaterThan(0);
        }

        const uploadsSibling = `${world.state}/uploads-extra/fake.png`;
        const ownRunSibling = `${world.state}/runs/${ownRun}-extra/handoffs/fake.md`;
        yield* fs.makeDirectory(`${world.state}/uploads-extra`, { recursive: true });
        yield* fs.makeDirectory(`${world.state}/runs/${ownRun}-extra/handoffs`, {
          recursive: true,
        });
        yield* fs.writeFileString(uploadsSibling, "not uploads");
        yield* fs.writeFileString(ownRunSibling, "not own run");
        for (const bad of [uploadsSibling, ownRunSibling]) {
          expect(
            reasonOf(
              yield* chat
                .artefactRegister({ runId: ownRun, path: bad, request: `sib-${bad}` })
                .pipe(Effect.flip),
            ),
          ).toContain("state directory");
        }

        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["plain.workflow.ts"],
  ));

test("grep enforces directory boundaries on sibling prefix directories", () =>
  proves(
    "collie-grep-prefix-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const closedDir = `${world.home}/.claude/projects`;
        const siblingDir = `${world.home}/.claude/projects-extra`;
        yield* fs.makeDirectory(closedDir, { recursive: true });
        yield* fs.makeDirectory(siblingDir, { recursive: true });
        yield* fs.writeFileString(`${closedDir}/secret.txt`, "PREFIX_NEEDLE_SECRET\n");
        yield* fs.writeFileString(`${siblingDir}/public.txt`, "PREFIX_NEEDLE_PUBLIC\n");

        const chat = yield* connect(world.state, { hostEnv: { HOME: world.home } });
        yield* chat.declare({
          frontDoor: "chat",
          conversation: "flock@mk-pc",
          said: "grep prefix check",
        });

        const { runId } = yield* chat.start({
          project: world.project,
          id: "plain",
          request: "start-grep-prefix",
          input: { note: "prefix" },
        });
        const siblingRunDir = `${world.state}/runs/${runId}-extra`;
        yield* fs.makeDirectory(siblingRunDir, { recursive: true });
        yield* fs.writeFileString(`${siblingRunDir}/note.txt`, "PREFIX_NEEDLE_RUN\n");

        expect(
          reasonOf(
            yield* chat.grep({ pattern: "PREFIX_NEEDLE", path: siblingRunDir }).pipe(Effect.flip),
          ),
        ).toContain("state directory");

        const parentSearch = yield* chat.grep({
          pattern: "PREFIX_NEEDLE",
          path: `${world.home}/.claude`,
          outputMode: "content",
        });
        expect(parentSearch.text).toContain("projects-extra/public.txt");
        expect(parentSearch.text).not.toContain("PREFIX_NEEDLE_SECRET");

        const missingStoreSibling = `${world.home}/.codex/sessions-extra`;
        yield* fs.makeDirectory(missingStoreSibling, { recursive: true });
        yield* fs.writeFileString(
          `${missingStoreSibling}/public.txt`,
          "BEFORE_MISSING_SIBLING\nPREFIX_NEEDLE_CODEX\nAFTER_MISSING_SIBLING\n",
        );

        const closedFile = `${world.home}/.claude/history.jsonl`;
        const closedFileSibling = `${world.home}/.claude/history.jsonl-extra`;
        const datedFile = `${world.home}/.claude/notes-2026-12-18.txt`;
        yield* fs.writeFileString(
          closedFile,
          "SECRET_HISTORY_BEFORE\nPREFIX_NEEDLE_HISTORY_SECRET\nSECRET_HISTORY_AFTER\n",
        );
        yield* fs.writeFileString(
          closedFileSibling,
          "PUBLIC_HISTORY_BEFORE\nPREFIX_NEEDLE_HISTORY_PUBLIC\nPUBLIC_HISTORY_AFTER\n",
        );
        yield* fs.writeFileString(
          datedFile,
          "DATED_BEFORE\nPREFIX_NEEDLE_HISTORY_DATED\nDATED_AFTER\n",
        );

        for (const lineNumbers of [false, true]) {
          const codexContext = yield* chat.grep({
            pattern: "PREFIX_NEEDLE_CODEX",
            path: `${world.home}/.codex`,
            outputMode: "content",
            context: 1,
            lineNumbers,
          });
          expect(codexContext.text).toContain("sessions-extra/public.txt");
          expect(codexContext.text).toContain("BEFORE_MISSING_SIBLING");
          expect(codexContext.text).toContain("PREFIX_NEEDLE_CODEX");

          const historyContext = yield* chat.grep({
            pattern: "PREFIX_NEEDLE_HISTORY",
            path: `${world.home}/.claude`,
            outputMode: "content",
            context: 1,
            lineNumbers,
          });
          expect(historyContext.text).toContain("history.jsonl-extra");
          expect(historyContext.text).toContain("PUBLIC_HISTORY_BEFORE");
          expect(historyContext.text).toContain("PREFIX_NEEDLE_HISTORY_PUBLIC");
          expect(historyContext.text).toContain(
            lineNumbers
              ? `${datedFile}:2:PREFIX_NEEDLE_HISTORY_DATED`
              : `${datedFile}:PREFIX_NEEDLE_HISTORY_DATED`,
          );
          expect(historyContext.text).toContain(
            lineNumbers ? `${datedFile}-1-DATED_BEFORE` : `${datedFile}-DATED_BEFORE`,
          );
          expect(historyContext.text).not.toContain("SECRET_HISTORY_BEFORE");
          expect(historyContext.text).not.toContain("PREFIX_NEEDLE_HISTORY_SECRET");
          expect(historyContext.text).not.toContain("SECRET_HISTORY_AFTER");
        }

        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["plain.workflow.ts"],
  ));

test("grepFiles rejects a sibling directory whose name starts with the allowed root prefix", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "collie-grep-root-" });
      const allowedRoot = `${base}/work`;
      const siblingRoot = `${base}/work-extra`;
      yield* fs.makeDirectory(allowedRoot, { recursive: true });
      yield* fs.makeDirectory(siblingRoot, { recursive: true });
      yield* fs.writeFileString(`${allowedRoot}/ok.txt`, "TARGET_LINE\n");
      yield* fs.writeFileString(`${siblingRoot}/escape.txt`, "TARGET_LINE\n");

      const ok = yield* grepFiles({ pattern: "TARGET_LINE", path: allowedRoot }, undefined, {
        allowed: [allowedRoot],
      });
      expect(ok.text).toContain(`${allowedRoot}/ok.txt`);

      const refused = yield* grepFiles({ pattern: "TARGET_LINE", path: siblingRoot }, undefined, {
        allowed: [allowedRoot],
      }).pipe(Effect.flip);
      expect(reasonOf(refused)).toContain("permitted root");
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  ));
