# Collie Host APM Performance & Telemetry Volume Investigation

**Date:** 2026-12-15  
**Target Service:** `collie-host` (`service.environment: "mk"`, `host.hostname: "vm-mk.cegohost.dk"`)  
**Kibana Dev Source:** `https://kibana-dev.cego.dk` (`traces-apm*`, `metrics-apm*`, `logs-apm.error-*`)  
**Collie Repo HEAD:** `862a3c34f` (`862a3c34f646667deaf68140047cee9571f1315a` — `perf: page undelivered reports on demand`)  
**Observed Deployed Versions:** `1.72.0` (12:20Z–13:23Z) and `1.73.0` (13:23Z–13:59Z)

---

## 1. Executive Summary & Data Scope

APM tracing was enabled on `collie-host` at **2026-12-15T12:20Z** (prior to that, only 2 `dev-verify` probe docs existed at 11:34Z). Over the first **~90–98 minutes** of live operation (12:20Z–13:58Z), a **single** development host (`vm-mk.cegohost.dk`, running ~470 live runs, 341 tasks, and ~31–34 alive agents) generated:

| Index Pattern      |                                      Doc Count (90–98 min) |                 Sustained Rate |                Projected Daily (1 Host) |     Projected Monthly (1 Host) |
| ------------------ | ---------------------------------------------------------: | -----------------------------: | --------------------------------------: | -----------------------------: |
| `traces-apm*`      |      **3,008,887** _(2,756,405 at 13:50Z; +252k in 8 min)_ | **~500–620 docs/s** (~31k/min) | **~44M docs/day** (~48 GB/day raw JSON) | **~1.3B docs/mo** (~1.4 TB/mo) |
| `metrics-apm*`     | **511,282** _(21,575 `apm.app.collie_host` + APM rollups)_ |                 **~90 docs/s** |                      **~7.8M docs/day** |              **~230M docs/mo** |
| `logs-apm.error-*` |                                                  **9,914** |              **~1.8 errors/s** |                    **~155k errors/day** |            **~4.7M errors/mo** |

### Key Headline Findings

1. **Critical Telemetry Firehose & Feedback Loop (P0):** `collie-host` is emitting **~500–620 trace docs/sec** despite having a 5 ms minimum span filter (`COLLIE_TRACE_MIN_MS = 5` in `src/tracing.ts:43`). Because the host is **CPU-saturated (avg 93.0% user + 20.8% sys = 113.8% CPU, peak 161.5%; RSS avg 1.33 GB, peak 1.83 GB)**, routine 0.5–2 ms disk/SQLite/IPC polling calls stall to **10–50 ms** and exceed the 5 ms cutoff — exporting **2.60M spans in the 5–100 ms band** via JSON-encoded OTLP (`OtlpSerialization.layerJson`), which adds further CPU/GC pressure. Furthermore, background fibers forked under `Engine.makeRegistry` inherit its startup `trace.id`, creating **1.38-million-span mega-traces** (`ade62d2a602842c11ff203941fb7d660`).
2. **99.4% of All Host Errors Are One Concurrency Bug (P0):** **9,852 of 9,914** error docs (and a **74.2% failure rate** on the `news` RPC: 4,775/6,535 failed) are `PlatformError: NotFound: FileSystem.rename (.../news/operations.jsonl.<pid>.tmp)`. `trimAudit` (`src/audit.ts:119-127`) uses `${process.pid}.tmp` without a unique suffix or lock, so concurrent `news` requests in the same host process clobber and race on the same temp file.
3. **Compaction & Agent Polling Storm Drives 65.5% of All Spans & >10 Hours of Cumulative Work (P0):** Eleven polling spans (`Compactors.readEvents`, `Compaction.readControl`, `Hc.coreSocket`, `Compactors.stoppedSince`, `Compactors.ranOutSince`, `Compaction.lostServer`, `Steering.herdKey`, `Compactors.takeHarnessQuestions`, `Compactors.questionsSince`, `Codex.boundThread`, `Codex.askedQuestions`) account for **1,969,592 docs (65.5% of all traces)**. Every 2 s across ~33 agents (plus on every board change via `tendQuestions`), the host reads and parses `telemetry.jsonl` **twice back-to-back**, re-reads `control.json`, re-parses `~/.config/herdr-core/config.toml` **42 times/sec**, and calls Codex `thread/loaded/list` + `thread/read` + `thread/items/list` **17 times/sec** (**25,724 s = 7.14 hours** cumulative in `Compactors.takeHarnessQuestions` alone!).
4. **SQLite Contention, N+1 Fanout & 250 ms `PRAGMA data_version` Polling (P1):** **331,510 `sqlite` docs (11.0%)** totaling **17,273 s (4.80 hours)**. Even `PRAGMA data_version` (polled every 250 ms in `src/store.ts:771,838,870-880`) takes **23.6 ms p50 / 178 ms p95** (31,216 spans). `Engine.viewOf` (50,032 calls, 8,743 s cumulative) and `Board.draw` (`Effect.forEach(..., readTask)`, 45,223 calls, 4,339 s cumulative) issue N+1 single-row queries serially.
5. **Slow Interactive / Foreground Operations (P1–P2):**
   - `Board.build` / `Board.draw`: **2.65 s p50, 28.8 s p95, 51.7 s p99, 127.2 s max** (381 builds, 2,641 s cumulative).
   - `Projects.repositoryCheckout`: **16.1 s p50, 20.8 s p95, 22.8 s p99** (spawns 4 sequential `git` subprocesses per checkout under `projectsRoot` with no cache).
   - `Verify.environmentOf` / `Verify.installedAt`: **3.04 s p50 / 4.83 s p95** (re-hashes binaries and installed packages repeatedly).
   - `Connections.probeGithub` + `probeGitlab`: **4,416 probes in 90 min (~49/min!)**, 1,500 s cumulative.

> **Note on `1.72.0` vs `1.73.0`:** Upgrading to `1.73.0` at ~13:23Z did **not** materially change the telemetry rate (~514 docs/s in 13:30–13:40Z and ~493 docs/s in 13:40–13:50Z) or eliminate any of the top bottlenecks listed below.

---

## 2. APM Overview

### 2.1 Top Transactions (90-Minute Window, 104,017 Total Transactions)

| Transaction Name                |      Count |      % Tx | v1.73 Count | Cumul. Duration (s) |     p50 (ms) |     p95 (ms) |     p99 (ms) |      Max (ms) |        Failures |
| ------------------------------- | ---------: | --------: | ----------: | ------------------: | -----------: | -----------: | -----------: | ------------: | --------------: |
| `verify`                        |        351 |      0.3% |          82 |            47,917.6 |     76,941.5 |    423,749.5 |    857,427.1 |   1,626,693.4 |              15 |
| `Workflow/implement@2.activity` |        413 |      0.4% |          92 |            36,269.6 |        576.6 |    620,584.7 |  1,428,641.1 |   2,370,755.1 |               0 |
| `Workflow/implement@2.run`      |         12 |      0.0% |           — |             8,675.5 |     43,007.5 |  3,096,125.2 |  3,315,707.2 |   3,370,602.8 |               0 |
| `Engine.viewOf`                 | **34,159** | **32.8%** |       9,251 |         **7,056.3** |         77.0 |    **784.2** |  **1,661.3** |      14,796.9 |               0 |
| `Board.build`                   |        381 |      0.4% |         103 |         **2,641.4** |  **2,647.9** | **28,832.0** | **51,726.8** | **127,188.6** |               0 |
| `ReviewRequests.start`          |         99 |      0.1% |           — |             1,767.9 | **17,609.2** |     22,733.3 |     24,646.6 |      43,404.9 |               0 |
| `Branches.read`                 |      2,386 |      2.3% |         750 |             1,629.1 |         60.5 |  **2,624.4** |      3,360.1 |       5,472.9 |               0 |
| `sqlite`                        | **24,265** | **23.3%** |       6,732 |             1,389.2 |         25.0 |        215.5 |        457.0 |       2,696.3 |               0 |
| `news`                          |  **6,535** |  **6.3%** |       2,056 |             1,074.4 |        112.0 |        370.1 |      1,458.8 |       4,682.4 | **4,775 (74%)** |
| `Merges.settle`                 |        101 |      0.1% |           — |               953.5 |      5,287.9 |     27,544.9 |     36,035.1 |      51,865.5 |               0 |
| `Connections.probeGithub`       |      2,117 |      2.0% |         625 |               952.0 |    **581.2** |        784.7 |        988.6 |       2,434.7 |               0 |
| `SideJobs.news`                 |        376 |      0.4% |         101 |               677.9 |        880.5 |      6,703.2 |     16,417.0 |      28,396.6 |               0 |
| `Connections.probeGitlab`       |      2,299 |      2.2% |         657 |               547.7 |         48.1 |        667.9 |        829.7 |       1,512.5 |               0 |
| `Engine.Registry.syncRecovery`  |  **8,008** |  **7.7%** |       2,627 |               499.1 |         24.4 |        236.2 |        594.5 |       2,535.3 |               0 |
| `Artefacts.reconcile`           |      1,443 |      1.4% |         607 |               311.6 |         49.9 |        877.6 |      2,270.6 |       5,603.5 |               0 |
| `Metrics.read`                  |      2,810 |      2.7% |       1,045 |               224.5 |         24.1 |        334.8 |        803.4 |       2,061.7 |               0 |
| `Processes.processOf`           |      5,041 |      4.8% |       5,022 |               143.1 |         19.0 |         80.4 |        140.9 |       1,488.0 |               0 |
| `Engine.makeRegistry`           |          2 |      0.0% |           — |                68.2 | **34,111.5** |     34,220.7 |     34,230.4 |      34,232.9 |               0 |

_(Long-lived streaming transactions like `faces`, `toasts`, `cleanup`, `watch`, `verifyFollow` are omitted from the latency bottleneck ranking because their duration reflects open stream lifetime rather than compute latency.)_

### 2.2 Top Spans by Volume & Cumulative Duration (2,678,937 Spans at Snapshot)

| Span Name                         |       Count |   % Spans | v1.73 Count | Cumul. Duration (s) |     p50 (ms) |     p95 (ms) |  p99 (ms) | Type  |
| --------------------------------- | ----------: | --------: | ----------: | ------------------: | -----------: | -----------: | --------: | ----- |
| `Compactors.readEvents`           | **381,717** | **14.2%** |     118,854 |             6,519.1 |         13.0 |         44.3 |      75.0 | `app` |
| `sqlite`                          | **276,534** | **10.3%** |      84,993 |        **15,883.7** |         22.4 |        229.0 |     478.3 | `db`  |
| `Compaction.readControl`          | **230,095** |  **8.6%** |      69,825 |             4,271.7 |         13.2 |         51.0 |      86.3 | `app` |
| `Hc.coreSocket`                   | **225,827** |  **8.4%** |      69,086 |             4,817.9 |         12.8 |         47.1 |     125.1 | `app` |
| `Compactors.stoppedSince`         | **193,408** |  **7.2%** |      60,113 |             3,272.8 |         12.7 |         43.9 |      74.7 | `app` |
| `Compactors.ranOutSince`          | **188,897** |  **7.1%** |      58,918 |             3,273.2 |         13.1 |         44.8 |      75.1 | `app` |
| `Compaction.lostServer`           | **157,672** |  **5.9%** |      49,463 |             2,775.9 |         12.6 |         48.1 |      82.4 | `app` |
| `Steering.herdKey`                | **126,492** |  **4.7%** |      39,881 |             2,453.8 |         12.5 |         46.2 |      90.1 | `app` |
| `Compactors.takeHarnessQuestions` |  **91,234** |  **3.4%** |      26,040 |        **25,724.0** |    **272.9** |    **597.6** | **942.2** | `app` |
| `Compactors.questionsSince`       |  **83,559** |  **3.1%** |      24,051 |             1,321.0 |         10.7 |         45.5 |      76.1 | `app` |
| `Codex.boundThread`               |  **76,491** |  **2.9%** |      22,735 |         **7,075.0** |     **77.7** |    **184.0** | **319.6** | `app` |
| `Codex.askedQuestions`            |  **76,457** |  **2.9%** |      22,728 |        **10,102.7** |    **113.8** |    **280.7** | **457.6** | `app` |
| `Journal.readRunWhole`            |      42,366 |      1.6% |      14,182 |             2,619.9 |         19.1 |        255.5 |     620.8 | `app` |
| `Processes.processOf`             |      36,587 |      1.4% |      15,576 |             1,039.4 |         18.9 |         79.8 |     135.7 | `app` |
| `Engine.engineSays`               |      24,119 |      0.9% |       7,664 |             1,569.5 |         20.2 |        293.8 |     661.4 | `app` |
| `Processes.groupOf`               |      23,373 |      0.9% |       6,919 |               474.2 |         15.3 |         53.7 |      88.4 | `app` |
| `Engine.polled`                   |      21,838 |      0.8% |       6,946 |             1,325.0 |         18.0 |        273.3 |     628.5 | `app` |
| `Engine.steered`                  |      19,163 |      0.7% |       5,990 |               912.1 |         13.2 |        162.5 |     534.8 | `app` |
| `Journal.readWhole`               |      18,683 |      0.7% |       5,792 |               621.0 |         13.6 |         53.2 |     170.7 | `app` |
| `Engine.asked`                    |      18,468 |      0.7% |       5,876 |               778.6 |         12.7 |        137.4 |     388.1 | `app` |
| `StepSteering.read`               |      18,352 |      0.7% |       5,948 |               756.9 |         15.6 |        159.3 |     339.9 | `app` |
| `Audit.read`                      |      16,606 |      0.6% |       5,227 |               780.1 |         17.7 |        152.3 |     658.1 | `app` |
| `Engine.viewOf`                   |      15,873 |      0.6% |       5,307 |             1,686.8 |         56.5 |        377.1 |   1,219.1 | `app` |
| `Verify.environmentOf`            |         743 |      0.0% |         205 |         **2,127.1** |  **3,044.7** |  **4,827.8** |   5,755.2 | `app` |
| `Verify.installedAt`              |       1,947 |      0.1% |         614 |         **2,017.6** |  **1,212.8** |  **2,287.3** |   2,901.8 | `app` |
| `Projects.repositoryCheckout`     |         102 |      0.0% |          32 |         **1,652.8** | **16,051.7** | **20,849.2** |  22,765.7 | `app` |
| `Recovery.branchMovement`         |         783 |      0.0% |         250 |             1,425.2 |      2,197.4 |      2,679.0 |   4,958.6 | `app` |
| `Verify.prepare`                  |         381 |      0.0% |         110 |             1,331.3 |      3,621.4 |      5,602.4 |   6,821.7 | `app` |

### 2.3 Top SQLite Statements (`span.name: "sqlite"`)

| Statement (Truncated)                                                    |      Count |  Cumul. (s) | p50 (ms) |  p95 (ms) |
| ------------------------------------------------------------------------ | ---------: | ----------: | -------: | --------: |
| `SELECT record, collie_archive.archived_at FROM collie_tasks LEFT ...`   |     45,223 | **4,339.1** | **55.4** | **319.5** |
| `SELECT control, key, data FROM collie_controls WHERE run = ? ORDER ...` |     21,292 | **2,432.7** | **71.2** | **371.7** |
| `PRAGMA data_version`                                                    | **31,216** | **1,546.5** | **23.6** | **177.6** |
| `SELECT data FROM collie_run_facts WHERE run = ? AND name = ?`           | **49,639** | **1,530.5** |     12.8 |     118.4 |
| `SELECT l.seq, l.line FROM collie_run_lines l WHERE l.run = ...`         |     27,958 | **1,503.9** |     17.5 |     229.5 |
| `SELECT run, decision, prompt, options, answer, request, asker, ...`     |     18,731 |       689.6 |     13.6 |     140.3 |
| `SELECT run, key, data FROM collie_controls WHERE control = ? ORDER ...` |      3,987 |       535.5 | **96.1** | **380.9** |
| `SELECT run, last_halt_at, last_halt_park, recovery_count, ...`          |     14,733 |       528.2 |     14.3 |     140.6 |
| `SELECT data FROM collie_narratives WHERE run = ? ORDER BY ordinal`      |     15,235 |       479.8 |     13.1 |     120.3 |
| `SELECT name, data FROM collie_run_facts WHERE run = ? ORDER BY name`    |      6,671 |       394.1 |     23.3 |     203.1 |

### 2.4 Host Resource Metrics (`metrics-apm*`, `apm.app.collie_host`, 386 samples) & Errors (`logs-apm.error-*`)

| Metric                                   |   Min |          Avg |          Max | Notes                                              |
| ---------------------------------------- | ----: | -----------: | -----------: | -------------------------------------------------- |
| `collie.host.process.cpu.user_percent`   |  0.0% |    **93.0%** |   **118.9%** | Main thread + worker pinned >1 core                |
| `collie.host.process.cpu.system_percent` |  0.0% |    **20.8%** |    **42.6%** | Heavy `/proc`, `stat`, `readFile`, SQLite syscalls |
| `collie.host.process.memory.rss`         | 79 MB | **1,329 MB** | **1,834 MB** | Sustained >1.3 GB RSS                              |
| `collie.host.process.memory.heap_used`   | 12 MB |   **523 MB** |   **872 MB** | High allocation / GC pressure                      |
| `collie.host.runs.live`                  |     1 |    **469.5** |          477 | —                                                  |
| `collie.host.agents.alive`               |     1 |     **31.1** |           34 | —                                                  |
| `collie.host.tasks.total`                |     2 |    **341.1** |          343 | —                                                  |

**Errors (`logs-apm.error-*`, 9,914 total):**

- **9,852 (99.4%)**: `PlatformError: NotFound: FileSystem.rename (/home/mk/.local/state/herdr/plugins/cego.collie/herd/.../news/operations.jsonl.<pid>.tmp)`
- **53 (0.5%)**: `HostRefused`
- **5**: `CodexError: thread/items/list: thread/items/list is not supported yet`
- **4**: `HttpClientError` / `LinearError` (`POST https://linear.standin/graphql`)

---

## 3. Telemetry Volume & Firehose Analysis

### 3.1 Ingest Rate & 10-Minute Timeline

```text
2026-12-15T12:20Z : 240,303 docs (400.5/s)  [v1.72.0]  (started mid-bucket)
2026-12-15T12:30Z : 352,071 docs (586.8/s)  [v1.72.0]
2026-12-15T12:40Z : 371,685 docs (619.5/s)  [v1.72.0]
2026-12-15T12:50Z : 339,086 docs (565.1/s)  [v1.72.0]
2026-12-15T13:00Z : 185,938 docs (309.9/s)  [v1.72.0]
2026-12-15T13:10Z : 312,515 docs (520.9/s)  [v1.72.0]
2026-12-15T13:20Z : 322,110 docs (536.9/s)  [v1.72.0 -> v1.73.0]
2026-12-15T13:30Z : 308,557 docs (514.3/s)  [v1.73.0]
2026-12-15T13:40Z : 295,767 docs (492.9/s)  [v1.73.0]
```

At **~520 docs/sec**, a single developer machine emits **~1.87M trace docs/hour** (~44.9M/day). If 10 developers enable APM simultaneously, Kibana dev would ingest **~450M docs/day (~480 GB/day raw JSON)** from `collie-host` alone.

### 3.2 Volume Breakdown by Subsystem (Out of 3,008,887 `traces-apm*` Docs)

| Category                           | Span / Transaction Names                                                                                                                                                                                                                                                          |          Docs | Share of All Traces |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------: | ------------------: |
| **1. Compaction / Agent Polling**  | `Compactors.readEvents`, `Compaction.readControl`, `Hc.coreSocket`, `Compactors.stoppedSince`, `Compactors.ranOutSince`, `Compaction.lostServer`, `Steering.herdKey`, `Compactors.takeHarnessQuestions`, `Compactors.questionsSince`, `Codex.boundThread`, `Codex.askedQuestions` | **1,969,592** |           **65.5%** |
| **2. SQLite Queries**              | `sqlite` (span + standalone tx)                                                                                                                                                                                                                                                   |   **331,510** |           **11.0%** |
| **3. Engine View / State Reads**   | `Engine.viewOf`, `Engine.Registry.syncRecovery`, `Engine.engineSays`, `Engine.polled`, `Engine.steered`, `Engine.asked`, `StepSteering.read`, `Journal.readRunWhole`, `Intent.read`, `Landing.read`                                                                               |   **256,630** |            **8.5%** |
| **4. Process Polling**             | `Processes.processOf`, `Processes.groupOf`                                                                                                                                                                                                                                        |    **66,942** |            **2.2%** |
| **5. Audit / `news` RPC**          | `news`, `Journal.readWhole`, `Audit.read`, `Audit.trim`, `Audit.once`, `Audit.recorded`                                                                                                                                                                                           |    **66,102** |            **2.2%** |
| **All Other Spans & Transactions** | `Board.*`, `Verify.*`, `Connections.*`, `Branches.*`, `Artefacts.*`, etc.                                                                                                                                                                                                         |       318,111 |               10.6% |
| **Total**                          |                                                                                                                                                                                                                                                                                   | **3,008,887** |          **100.0%** |

### 3.3 High-Fanout "Mega-Traces" (Startup Context Leak)

Just **4 traces account for 2,158,631 docs (~78% of all telemetry at snapshot)**:

| `trace.id`                         | Docs in 1 Trace | Version     | Root Transaction(s)                             | Dominant Spans                                                                                                                             |
| ---------------------------------- | --------------: | ----------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `ade62d2a602842c11ff203941fb7d660` |   **1,376,428** | 1.72 / 1.73 | `Engine.makeRegistry`, `Workflow/implement@2.*` | `Compactors.readEvents` (237k), `Compaction.readControl` (144k), `Hc.coreSocket` (142k), `Compactors.stoppedSince` (120k), `sqlite` (120k) |
| `acbe3aee3ef8ff1c1da20c15289091e5` |     **568,555** | 1.73.0      | `Engine.makeRegistry`, `Workflow/implement@2.*` | `Compactors.readEvents` (100k), `Compaction.readControl` (58k), `Hc.coreSocket` (58k), `Compactors.stoppedSince` (50k)                     |
| `44b87a915ad0ebe2d1cf892d62422cd7` |     **107,874** | 1.72.0      | `Workflow/implement@2.*`                        | `Compactors.readEvents` (22k), `Compaction.readControl` (13k), `Hc.coreSocket` (13k)                                                       |
| `4f4caa2c43054f3e88a71908e203b6de` |     **105,774** | 1.72 / 1.73 | `run`, `Workflow/implement@2.*`                 | `Compactors.readEvents` (22k), `Compaction.readControl` (13k), `Hc.coreSocket` (13k)                                                       |
| `db7606893615591a9f8df710d646522f` |      **24,026** | 1.72 / 1.73 | `news` (2,073×)                                 | `Journal.readWhole` (5.8k), `Audit.read` (4.0k), `Audit.trim` (2.1k)                                                                       |
| `551e251f5af871af72ccd3185f8febd9` |      **12,032** | 1.73.0      | `CheckProcesses.host` (1×)                      | `Processes.processOf` (11,731×), `Processes.groupOf` (278×)                                                                                |

**Root Cause:** `Engine.makeRegistry` (`src/engine.ts:7859`) and `CheckProcesses.host` (`src/check-processes.ts:611`) are wrapped in `Effect.fn(...)` and fork long-lived background loops (`Effect.forkScoped`) inside that active span context. Every subsequent workflow activity, polling tick, and SQLite query inherits the startup `trace.id` forever. These mega-traces break Kibana APM's waterfall UI and defeat trace-based sampling.

### 3.4 Document Payload Size & Attribute Bloat

- **Span JSON size:** ~997 bytes (`Compactors.readEvents`) to ~1,229 bytes (`sqlite`, which embeds full SQL text in `span.db.statement` including leading whitespace/newlines). Average ~1.1 KB/doc × 3.01M docs = **~3.3 GB raw JSON in 98 minutes**.
- **Error JSON size:** ~2,332–2,360 bytes/doc due to full Bun bundle stack traces (`/$bunfs/root/collie-linux-x64.new:...`) repeated 9,852 times for the exact same `FileSystem.rename` race (~23 MB of duplicate stack traces in 90 min).
- **Good news on labels:** Custom attributes are minimal (`labels: { code_owner_team: "frontend" }`, `effect_sql_method`), so the bloat is **sheer doc cardinality & count**, not oversized custom span attributes.

### 3.5 Host-Side OTel Configuration & Overhead (`src/tracing.ts:15-61`)

```ts
// src/tracing.ts:15-32, 43-59
const minMs = yield * Config.Number("COLLIE_TRACE_MIN_MS").pipe(Config.withDefault(5));
const tracer = Layer.effect(Tracer.Tracer)(
  Effect.map(OtlpTracer.make({ url: `${endpoint.value}/v1/traces`, resource }), (inner) =>
    atLeast(inner, minMs),
  ),
);
// ...
return tracer.pipe(
  Layer.provideMerge(logger),
  Layer.provide([OtlpSerialization.layerJson, FetchHttpClient.layer]),
);
```

Four compounding issues in `src/tracing.ts`:

1. **`atLeast` filters at `span.end()`, not `span.start()` (`src/tracing.ts:19-29`):** Every `Effect.fn` call still allocates a span object, captures timestamps/context, binds `span.end`, and tracks parent pointers — even for sub-5ms calls that are later dropped.
2. **5 ms threshold fails under CPU saturation:** APM confirms `min(span.duration.us) == 5000` (0 spans < 5 ms), yet **816k spans are 5–10 ms**, **2.34M (87%) are 5–50 ms**, and **2.60M (97%) are 5–100 ms**. Because the event loop is pinned at >110% CPU, trivial disk/SQLite reads routinely cross 5 ms and flood the exporter.
3. **JSON serialization instead of Protobuf (`src/tracing.ts:58`):** `OtlpSerialization.layerJson` serializes ~520 spans/sec (~570 KB/s) as JSON on the main Bun thread, adding CPU and heap churn.
4. **No sampling rate, no polling-span exclusion, no root-span detachment for background loops.**

### 3.6 Concrete Volume-Reduction Recommendations

| #            | Recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Target Code                                                                               |                                                             Est. Doc Reduction |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -----------------------------------------------------------------------------: |
| **V1**       | **Stop instrumenting high-frequency inner polling helpers with `Effect.fn` spans** (use `Effect.fnUntraced` — as `readBindings` in `src/processes.ts:182` already does — or emit only on error / state change / slow threshold > 250 ms) for `Compactors.readEvents`, `Compaction.readControl`, `Hc.coreSocket`, `Compactors.stoppedSince`, `Compactors.ranOutSince`, `Compaction.lostServer`, `Steering.herdKey`, `Compactors.questionsSince`, `Processes.processOf`, `Processes.groupOf`, and `PRAGMA data_version`. | `src/compactors.ts`, `src/compaction.ts`, `src/hc.ts`, `src/processes.ts`, `src/store.ts` |                                              **~69%** (~2.07M docs eliminated) |
| **V2**       | **Fix the underlying polling storm & caching** (P0-3 & P1-4 below) so `Compactors.takeHarnessQuestions`, `Codex.boundThread`, `Codex.askedQuestions`, and N+1 `sqlite`/`Engine.viewOf` calls actually happen 10–50× less often.                                                                                                                                                                                                                                                                                        | `src/agents.ts`, `src/codex.ts`, `src/engine.ts`                                          |                               **Additional ~18–20%** (and cuts real host CPU!) |
| **V3**       | **Raise `COLLIE_TRACE_MIN_MS` default from `5` ms to `25–50` ms** (while always exporting spans with `Exit.isFailure(exit)` so errors are never dropped!) and switch `OtlpSerialization.layerJson` -> `OtlpSerialization.layerProtobuf` (if collector supports OTLP/proto, which Elastic APM Server does).                                                                                                                                                                                                             | `src/tracing.ts:15-59`                                                                    | **~85% of remaining non-error spans** (p50 is 16 ms; 87% of spans are < 50 ms) |
| **V4**       | **Detach background fibers from startup spans** (`Effect.withParentSpan` / `Tracer.withSpanContext` or `Effect.forkDaemon` outside `Engine.makeRegistry` & `CheckProcesses.host` spans) so each workflow step / poll cycle / RPC has its own bounded `trace.id` instead of 1.38M-span mega-traces.                                                                                                                                                                                                                     | `src/engine.ts:7859`, `src/check-processes.ts:611`                                        |                             Eliminates mega-traces; enables head/tail sampling |
| **V5**       | **Fix `Audit.trim` rename race** (P0-2 below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `src/audit.ts:119-127`                                                                    |                                     **-99.4% of error docs** (-9,852 docs/90m) |
| **Combined** | **V1 + V2 + V3 + V4 + V5**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |                                                                                           |                            **~95–98% reduction** (~520/s -> **<15–25 docs/s**) |

---

## 4. Prioritized Performance Optimization Opportunities

### P0-1: Eliminate Compaction & Agent Polling Storm (65.5% of Spans, >10 Hours Cumulative Time)

- **Measured APM Evidence:**
  - `Compactors.takeHarnessQuestions`: **91,234 calls** (~17/sec), **25,724 s (7.14 hours)** cumulative, **p50 272.9 ms, p95 597.6 ms, p99 942.2 ms**.
    - Child `Codex.askedQuestions`: **76,457 calls**, **10,102.7 s**, **p50 113.8 ms, p95 280.7 ms**.
    - Child `Codex.boundThread`: **76,491 calls**, **7,075.0 s**, **p50 77.7 ms, p95 184.0 ms**.
  - `Compactors.readEvents`: **381,717 calls** (~71/sec), **6,519.1 s**, **p50 13.0 ms** — called back-to-back by `Compactors.stoppedSince` (**193,408 calls**, 3,273 s) and `Compactors.ranOutSince` (**188,897 calls**, 3,273 s).
  - `Compaction.readControl`: **230,095 calls** (~43/sec), **4,271.7 s**, **p50 13.2 ms** — called by `Compaction.lostServer` (**157,672 calls**) and `takeHarnessQuestions` (**91,234 calls**).
  - `Hc.coreSocket`: **225,827 calls** (~42/sec), **4,817.9 s**, **p50 12.8 ms**.
  - Sample mega-traces: `acbe3aee3ef8ff1c1da20c15289091e5` (568k docs, v1.73.0), `ade62d2a602842c11ff203941fb7d660` (1.38M docs).
- **Source Code Location & Root Cause:**
  1. **`src/hc.ts:95-114` (`coreSocket`):** Every single call to `herdr-core` reads `~/.config/herdr-core/config.toml` from disk, runs `Bun.TOML.parse`, Schema-decodes it, and `fs.exists("/run/user/<uid>")` — with **zero memoization** — 42 times/sec for a path that never changes during host lifetime.
  2. **`src/codex.ts:284-387` (`boundThread` + `askedQuestions`) & `src/compactors.ts:834-861` (`takeHarnessQuestions`):** Called every `DEFAULT_POLL_MS = 2000` ms per active agent (`src/agents.ts:3175`) **AND** for _every_ agent directory in `controlDir` on _every_ board change (`src/host.ts:2356-2358` -> `src/agents.ts:3334-3336`, `tendQuestions`). Each call resolves `boundThread` via `thread/loaded/list` + N× `thread/read` RPCs, then fetches 100 items via `thread/items/list`, then re-reads `questions.jsonl` from disk.
  3. **`src/compactors.ts:227-245, 1140-1175` (`readEvents`, `ranOutSince`, `stoppedSince`):** Both `ranOutSince` (`src/agents.ts:4048`) and `stoppedSince` (`src/agents.ts:4503`) independently read and JSON-parse the entire 200-line `telemetry.jsonl` file on every 2 s poll tick.
  4. **`src/compaction.ts:389-401, 762-786` (`readControl`, `lostServer`):** `control.json` is re-read and decoded from disk on every poll tick for every agent even though `control.json` is only written on agent launch/install (`writeControl`, line 403).
- **Recommended Optimizations:**
  1. **Memoize `coreSocket` per host env** (or stat-mtime cache `config.toml`) -> eliminates **225k disk reads + TOML parses/90m** immediately (zero risk).
  2. **Cache `boundThread` per agent/endpoint** (re-resolve only on RPC error or agent restart) and **stop polling `takeHarnessQuestions` for all agents on every board change** (implement D1 of `docs/adr/draft-a-moved-fact-costs-the-same-at-any-number-of-live-runs.md`: only tend the specific agent whose state moved, and back off Codex question polling to 5–10 s or push-based notifications when idle). Expected win: **>80% reduction in `takeHarnessQuestions` / `Codex.*` time (~20,000+ s saved per 90 min)** and major host CPU relief.
  3. **Fuse `ranOutSince` + `stoppedSince` into a single `readEvents` pass** (and skip re-parsing `telemetry.jsonl` when `(mtimeMs, size)` is unchanged) and **cache `readControl` by `(mtimeMs, size)`** -> cuts ~611k disk+JSON-parse ops/90m by >95%.

---

### P0-2: Fix `Audit.trim` Concurrent Temp-File Race (74.2% `news` Failure Rate, 99.4% of Host Errors)

- **Measured APM Evidence:**
  - `news` transaction: **6,535 calls**, **4,775 failures (74.2% failure rate!)**, 1,074.4 s cumulative, p50 112.0 ms, p95 370.1 ms.
  - `logs-apm.error-*`: **9,852 / 9,914 errors (99.4%)** are `PlatformError: NotFound: FileSystem.rename (/home/mk/.local/state/herdr/plugins/cego.collie/herd/111cd49d83877d8a/news/operations.jsonl.<pid>.tmp)`.
  - Sample failing traces: `de65d56db2976025b79c07b4f26109a2` (584 `news` txs, v1.73.0), `db7606893615591a9f8df710d646522f` (2,073 `news` txs).
- **Source Code Location & Root Cause:**
  - `src/audit.ts:114-128` (`trimAudit`), called from `src/host.ts:4311` (`trimAudit(trail, NEWS_TRAIL)` — and 7 other trail sites in `src/host.ts:2832, 3382, 3396, 3433, 3451, 3488, 3520, 3557`):
    ```ts
    const tmp = `${fileOf(runDir)}.${process.pid}.tmp`;
    yield* fs.writeFileString(tmp, ...);
    yield* fs.rename(tmp, fileOf(runDir));
    ```
  - All concurrent `news` requests inside the single `collie-host` process share the same `process.pid`. Fiber A writes `operations.jsonl.<pid>.tmp`, Fiber B overwrites it, Fiber A renames it away, and Fiber B fails on `fs.rename` with `ENOENT` (`NotFound`). Worse, `trimAudit` is called on **every single `news` RPC** (reading and rewriting the entire `operations.jsonl` file 2,000+ times/90m!).
- **Recommended Optimization:**
  - Use a unique temp filename (`${fileOf(runDir)}.${process.pid}.${crypto.randomUUID()}.tmp`) **and** serialize per-trail trims with a keyed `Semaphore(1)` (or coalesce trims so `trimAudit` only runs every N appends or when `lines.length > keep * 1.5` instead of rewriting on every single `news` call).
  - **Expected win:** Drops `news` failure rate from **74.2% -> ~0%**, eliminates **99.4% of error telemetry**, and cuts `Journal.readWhole` / `Audit.read` / `Audit.trim` I/O by ~80%.

---

### P1-3: Reduce SQLite Contention, N+1 `Engine.viewOf` / `readTask` Fanout, and 250 ms `PRAGMA data_version`

- **Measured APM Evidence:**
  - Total `sqlite` spans + standalone transactions: **331,510 docs**, **17,273 s (4.80 hours)** cumulative, p50 **22.4 ms**, p95 **229.0 ms**, p99 **478.3 ms**, max **7,044 ms**.
  - Top queries:
    1. `SELECT record, collie_archive.archived_at FROM collie_tasks LEFT JOIN...`: **45,223 calls**, **4,339.1 s**, **p50 55.4 ms, p95 319.5 ms**.
    2. `SELECT control, key, data FROM collie_controls WHERE run = ? ORDER...`: **21,292 calls**, **2,432.7 s**, **p50 71.2 ms, p95 371.7 ms**.
    3. `PRAGMA data_version`: **31,216 calls**, **1,546.5 s**, **p50 23.6 ms, p95 177.6 ms**.
    4. `SELECT data FROM collie_run_facts WHERE run = ? AND name = ?`: **49,639 calls**, **1,530.5 s**, p50 12.8 ms, p95 118.4 ms.
    5. `SELECT l.seq, l.line FROM collie_run_lines l WHERE l.run = ?...`: **27,958 calls**, **1,503.9 s**, p50 17.5 ms, p95 229.5 ms.
  - `Engine.viewOf`: **34,159 transactions + 15,873 spans = 50,032 calls**, **8,743 s cumulative**, **p50 77.0 ms, p95 784.2 ms, p99 1,661.3 ms, max 14.8 s** (sample traces: `b951cc58caf2e0bd6664e19ffa7bccf6` at 7,732 ms, `58d208d6d189b3fcaaf2fc43e53790d5` at 7,700 ms).
  - `Engine.Registry.syncRecovery`: **8,008 calls** (~1.5/sec), 499.1 s, p95 236.2 ms.
- **Source Code Location & Root Cause:**
  1. **`src/store.ts:771, 838, 870-881`:** `const ELSEWHERE_EVERY = "250 millis"` polls `PRAGMA data_version` 4×/sec on the main SQLite connection. Under load, this adds 31k queued DB ops/90m and 1,546 s of span time for an external-writer check that is documented as a rare fallback (ADR-0040: only the host writes).
  2. **`src/board.ts:1254-1257` & `src/host.ts:1490`:** `Effect.forEach([...new Set(taskIds)], readTask)` runs **343 individual `SELECT ... FROM collie_tasks LEFT JOIN collie_archive ...`** queries **one-by-one** instead of a single `WHERE id IN (...)` batch query or `listTasks()`.
  3. **`src/engine.ts:9054-9160` (`viewOf`):** Each `viewOf(row)` executes ~8–12 separate single-run SQLite/FS reads (`readLinkDeliveries`, `readStepSteering`, `optionsNow`, `controlsIn([row.run])`, `readMetrics`, `catalogue.reports(row.run)`, `steered`, `mergeRequestOf`, `readLanding`, `engineSays`, `polled`, `asked`). In trace `acbe3aee3ef8ff1c1da20c15289091e5`, a 150 ms slice shows 30+ back-to-back `SELECT data FROM collie_run_facts WHERE run = ? AND name = ?` and `Engine.asked` queries firing serially.
  4. **`src/records.ts:46-51`:** Verify indexes on `collie_controls(run, control)`, `collie_controls(control, run)`, `collie_run_facts(run, name)`, `collie_tasks(id)` / `collie_archive(id)` — `collie_controls WHERE control = ?` has **96.1 ms p50 / 380.9 ms p95**, strongly suggesting either a missing index or heavy event-loop queueing on the single `SqliteClient` connection.
- **Recommended Optimizations:**
  1. **Batch `readTask` into `readTasks(ids)`** (`WHERE id IN (...)` or `SELECT ...` once per board build) -> replaces 343 queries/build with **1 query** (eliminating most of the 45,223 calls / 4,339 s).
  2. **Batch `Engine.viewOf` reads** (`controlsIn(allRunIds)`, `factsIn(allRunIds, names)`, `narrativesIn(allRunIds)`) when building views for multiple runs, and load all needed `collie_run_facts` for a single run in **one** `WHERE run = ?` query instead of 4–6 separate `WHERE run = ? AND name = ?` queries.
  3. **Slow `ELSEWHERE_EVERY` from `250 millis` to `2–5 seconds`** (or watch `host.db-wal` mtime with `fs.watch` / stat before running `PRAGMA data_version`), and run `EXPLAIN QUERY PLAN` on the top 5 queries above to ensure covering indexes exist.

---

### P1-4: Optimize `Board.build` / `Board.draw` Tail Latency (28.8 s p95, 51.7 s p99, 127.2 s Max)

- **Measured APM Evidence:**
  - `Board.build`: **381 calls**, **2,641.4 s** cumulative, **p50 2.65 s, p95 28.83 s, p99 51.73 s, max 127.19 s**.
  - Waterfall of slow v1.73.0 traces:
    - `55de9f8f95253ad6a810e73a7593d348` (**45.73 s**): `Board.draw` 45.72 s -> `Flow.task` (122×, 4.74 s), `sqlite` (65×, 4.65 s), `Flow.lane` (129×, 4.49 s), `Plan.planIssuesIn` (188×, 2.72 s), `Board.reopenedOf` (19×, 1.77 s), `Board.finishedAt`/`Cards.finishedOnRecord` (17×, 1.50 s), `Journal.readRunWhole` (8×, 1.29 s), `Flow.link` (15×, 1.22 s), `Board.fanOf` (10×, 1.15 s).
    - `2231ff47060b559c3975cef7e394f436` (**38.33 s**): `Plan.planIssuesIn` (**326×, 5.49 s**), `Flow.task` (185×, 5.95 s), `Flow.lane` (187×, 5.30 s), `sqlite` (59×, 4.02 s), `Board.reopenedOf` (27×, 2.65 s), `Board.finishedAt` (23×, 2.60 s).
- **Source Code Location & Root Cause:**
  - `src/board.ts:1242-1430` (`drawBoard`):
    - Line 1254: sequential `Effect.forEach(..., readTask)` over all 343 tasks.
    - Line 1317: sequential `Effect.forEach(groups, ...)` over all 343 task groups (with `yield* boundary` yielding to foreground, which stretches wall-clock time when the event loop is saturated).
    - Line 1425: `for (const run of runs) issues = Math.max(issues, yield* planIssuesIn(run.dir))` — **188–326 sequential `Plan.planIssuesIn` calls per board build**!
    - Also note ~18–20 s of wall-clock time inside `Board.draw` is **not covered by exported child spans** (combination of sub-5ms filtered spans × 343 groups, `yield* boundary` preemption delays, and synchronous JSON/card derivation on the saturated main thread).
- **Recommended Optimizations:**
  1. Batch `readTask` (P1-3) and batch/cache `planIssuesIn` by run revision (only recompute when a run's plan files or revision changed).
  2. Reuse `opts.cards` (`KeptCards`) aggressively for unchanged tasks (the `KeptCards` plumbing exists at `src/board.ts:1239`, yet 185+ tasks are still running full `Flow.task` / `Flow.lane` / `Plan.planIssuesIn` during p95 builds — audit why cache invalidation is firing across so many tasks at once).
  3. **Expected win:** Cuts p95 `Board.build` from **28.8 s -> <2–3 s**.

---

### P1-5: Replace Sequential `git` Subprocesses in `Projects.repositoryCheckout` (16.1 s p50, 22.8 s p99)

- **Measured APM Evidence:**
  - `Projects.repositoryCheckout`: **102 calls**, **1,652.8 s (27.5 min)** cumulative, **p50 16.05 s, p95 20.85 s, p99 22.77 s**.
  - Direct contributor to `ReviewRequests.start` (**99 calls, p50 17.61 s, p95 22.73 s, max 43.40 s**; sample trace `7b0cadd54c1f861abfd0a60666af0b28` where 2× `Projects.repositoryCheckout` took **33.55 s** and 2× `Projects.checkoutsUnder` took **12.51 s**).
- **Source Code Location & Root Cause:**
  - `src/projects.ts:67-125`:
    - `checkoutsUnder(root.path)` recursively walks the entire projects directory tree (~6.5 s per call!).
    - Then for **every** discovered checkout, lines 89–114 run **up to 4 sequential `git` subprocesses** (`git remote get-url origin`, `git config --get remote.origin.url`, `git remote get-url upstream`, `git config --get remote.upstream.url`) with zero concurrency and zero caching!
- **Recommended Optimization:**
  - Read `.git/config` directly via `fs.readFileString` (resolving `.git` file indirection for worktrees) instead of spawning 4 `git` subprocesses per repo, run with bounded concurrency (`{ concurrency: 16 }`), and cache the `projectsRoot` checkout-to-remote index in memory with a short TTL (e.g., 60 s) or invalidate on miss.
  - **Expected win:** Drops `Projects.repositoryCheckout` from **16.1 s -> <50 ms** (~300× speedup) and cuts `ReviewRequests.start` p50 from **17.6 s -> ~1–2 s**.

---

### P2-6: Cache `Verify.environmentOf` / `Verify.installedAt` (3.04 s p50, 2,127 s Cumulative)

- **Measured APM Evidence:**
  - `Verify.environmentOf`: **743 calls**, **2,127.1 s (35.5 min)** cumulative, **p50 3.04 s, p95 4.83 s, p99 5.76 s**.
  - `Verify.installedAt`: **1,947 calls**, **2,017.6 s (33.6 min)** cumulative, **p50 1.21 s, p95 2.29 s**.
  - `Verify.prepare`: **381 calls**, **1,331.3 s**, **p50 3.62 s, p95 5.60 s**.
- **Source Code Location & Root Cause:**
  - `src/verify.ts:438-450`: Every call hashes the executable (`identityOf`), every `TOOLCHAIN_RUNTIMES` binary on `PATH`, and every package root via `installedAt(root)` from scratch — even when called repeatedly for the same checkout/worktree within seconds.
- **Recommended Optimization:**
  - Cache `identityOf(path)` keyed by `(realpath, mtimeMs, size)` and cache `installedAt(root)` keyed by lockfile/manifest `(mtimeMs, size)` (e.g., `bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `node_modules/.package-lock.json`).
  - **Expected win:** Cuts `Verify.environmentOf` / `Verify.prepare` from **3–5 s -> <50 ms** on cache hit.

---

### P2-7: Throttle / Cache `Connections.probeGithub` & `probeGitlab` (4,416 Probes in 90 Min)

- **Measured APM Evidence:**
  - `Connections.probeGithub`: **2,117 calls** (~23.5/min), **952.0 s** cumulative, **p50 581.2 ms, p95 784.7 ms**.
  - `Connections.probeGitlab`: **2,299 calls** (~25.5/min), **547.7 s** cumulative, **p50 48.1 ms, p95 667.9 ms**.
- **Source Code Location & Root Cause:**
  - `src/forge/github.ts:81-102` spawns `gh auth status --active --hostname github.com` (~580 ms subprocess + TLS/API check) on every `connectionsOnMachine` call (`src/connections.ts:71-104`, `src/host.ts:3457`). At ~49 forge probes/minute, every connected UI/client poll is spawning `gh` and `glab` subprocesses continuously.
- **Recommended Optimization:**
  - Single-flight coalesce (`Effect.cachedWithTTL` for 30–60 s, with explicit bypass on user-triggered "recheck" / login fix) in `connectionsOnMachine`.
  - **Expected win:** Cuts 4,416 subprocesses/90m down to **~180** (-96%), saving ~1,440 s of subprocess/network overhead.

---

### P2-8: Fix `Processes.processOf` 250 ms Polling & Uncached `readsSessions`

- **Measured APM Evidence:**
  - `Processes.processOf`: **36,587 spans + 5,041 transactions = 41,628 calls**, **1,182 s** cumulative, p50 18.9 ms.
  - `Processes.groupOf`: **23,373 spans + 427 transactions = 23,800 calls**, 482 s cumulative.
  - Single `CheckProcesses.host` trace `551e251f5af871af72ccd3185f8febd9` (v1.73.0) emitted **11,731 `Processes.processOf` spans**.
- **Source Code Location & Root Cause:**
  - `src/check-processes.ts:667-676` (`exitOf`): polls `stillRunning(record.leader)` -> `processOf` every **250 ms** for the entire duration of every taken-over check.
  - `src/processes.ts:106-116`: `readsSessions` executes `fs.exists("/proc/self/stat")` on **every single call** to `processOf`, `startedOf`, `sessionOf`, and `groupOf` instead of memoizing once at module/layer init.
- **Recommended Optimization:**
  - Memoize `readsSessions` once per host process, use `process.kill(pid, 0)` (or `Effect.fnUntraced` `/proc/<pid>/stat`) for liveness checks, and increase `exitOf` poll interval to 1 s (or watch the exit-status file with `fs.watch` + 2 s backstop).

---

### 4.9 Status Against Existing Performance ADRs

- **`docs/adr/draft-the-host-reads-records-on-a-thread-of-its-own.md`:** Implemented (`src/door.ts` Bun Worker serves `identity` and `runDetail`), which isolates interactive record opens from main-thread stalls — **however**, the main thread is still pinned at **~114% CPU** by the polling storm (P0-1) and SQLite N+1s (P1-3).
- **`docs/adr/draft-a-moved-fact-costs-the-same-at-any-number-of-live-runs.md`:** **Still open / unimplemented in `HEAD` (`862a3c34f`).** `src/host.ts:2356-2358` still triggers `registry.tendQuestions` on every `SharedBoard.changed` event, and `src/agents.ts:3334` still loops over all agents in `controlDir` calling `takeHarnessQuestions`. Implementing D1 of this ADR directly addresses a large portion of P0-1.

---

## 5. Instrumentation & Observability Gaps

1. **Uninstrumented / Filtered Self-Time in `Board.draw` (~18–20 s gap) and `Engine.viewOf` (~3.2 s gap):**
   - In `Board.build` trace `55de9f8f95253ad6a810e73a7593d348` (45.7 s), exported child spans sum to ~26 s, leaving ~20 s unaccounted for (either hundreds of sub-5ms spans dropped by `atLeast`, `Foreground.boundary` cooperative yields, or uninstrumented synchronous card assembly).
   - In `Engine.viewOf` trace `b951cc58caf2e0bd6664e19ffa7bccf6` (7,732 ms), only 3 child spans were exported (`sqlite` 79 ms, `sqlite` 33 ms, `Engine.steered` 4,358 ms), leaving **3,260 ms** unexplained.
   - **Recommendation:** Add coarse phase spans around `Board.draw` (`Board.loadTasks`, `Board.flowInputs`, `Board.deriveCards`) and `Engine.viewOf` (`Engine.viewOf.controls`, `Engine.viewOf.metrics`, `Engine.viewOf.mr`) while removing fine-grained per-item/polling spans.
2. **Error spans can be silently dropped by `atLeast` (`src/tracing.ts:23`):** If a span fails in `< 5 ms`, `atLeast` sets `span.sampled = false` without checking `Exit.isFailure(exit)`. Always export failed spans regardless of duration.
3. **Host OTel exporter has no self-metrics:** There is no metric tracking dropped vs exported spans or OTLP export latency/failures, making telemetry firehoses invisible until Kibana storage spikes.
4. **Event-loop lag histogram in `metrics-apm*`:** `collie.host.event_loop.lag` is emitted as parallel `counts`/`values` arrays (which ES `max`/`percentiles` cannot aggregate directly on `values` across buckets); emitting an OTel histogram or summary gauge (p95/max lag per interval) would make event-loop stalls directly alertable in Kibana.

---

## 6. Reproducibility Appendix

All telemetry numbers were queried from `https://kibana-dev.cego.dk/internal/search/ese` (with `Authorization: ApiKey <redacted>`, `kbn-xsrf: true`, `x-elastic-internal-origin: Kibana`) against `traces-apm*`, `metrics-apm*`, and `logs-apm.error-*` on `2026-12-15` (~13:50Z–13:59Z).

### Key Elasticsearch Query Templates

**1. Top Spans by Volume & Duration:**

```json
{
  "size": 0,
  "track_total_hits": true,
  "query": {
    "bool": {
      "filter": [
        { "range": { "@timestamp": { "gte": "now-24h" } } },
        { "term": { "service.name": "collie-host" } },
        { "term": { "processor.event": "span" } }
      ]
    }
  },
  "aggs": {
    "by_name": {
      "terms": { "field": "span.name", "size": 40, "order": { "_count": "desc" } },
      "aggs": {
        "total_us": { "sum": { "field": "span.duration.us" } },
        "pcts": { "percentiles": { "field": "span.duration.us", "percents": [50, 95, 99] } }
      }
    }
  }
}
```

**2. Top SQLite Statements:**

```json
{
  "size": 0,
  "query": {
    "bool": {
      "filter": [
        { "range": { "@timestamp": { "gte": "now-24h" } } },
        { "term": { "service.name": "collie-host" } },
        { "term": { "span.name": "sqlite" } }
      ]
    }
  },
  "aggs": {
    "by_stmt": {
      "terms": { "field": "span.db.statement", "size": 25, "order": { "total_us": "desc" } },
      "aggs": {
        "total_us": { "sum": { "field": "span.duration.us" } },
        "pcts": { "percentiles": { "field": "span.duration.us", "percents": [50, 95, 99] } }
      }
    }
  }
}
```

**3. High-Fanout Traces:**

```json
{
  "size": 0,
  "query": {
    "bool": {
      "filter": [
        { "range": { "@timestamp": { "gte": "now-24h" } } },
        { "term": { "service.name": "collie-host" } }
      ]
    }
  },
  "aggs": {
    "by_trace": {
      "terms": { "field": "trace.id", "size": 20, "order": { "_count": "desc" } },
      "aggs": {
        "tx_names": { "terms": { "field": "transaction.name", "size": 5 } },
        "top_spans": { "terms": { "field": "span.name", "size": 5 } }
      }
    }
  }
}
```
