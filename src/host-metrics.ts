import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Stream from "effect/Stream";
import { syncer } from "./costs";

const MS_BOUNDARIES = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000];
const LAG_BOUNDARIES = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

export const processMemoryRss = Metric.gauge("collie.host.process.memory.rss", {
  description: "Resident set size of collie-host in bytes",
});

export const processMemoryHeapUsed = Metric.gauge("collie.host.process.memory.heap_used", {
  description: "JS heap used by collie-host in bytes",
});

export const processMemoryHeapTotal = Metric.gauge("collie.host.process.memory.heap_total", {
  description: "JS heap total allocated by collie-host in bytes",
});

export const processCpuUserPercent = Metric.gauge("collie.host.process.cpu.user_percent", {
  description: "User CPU utilization percent of one core over the last sample window",
});

export const processCpuSystemPercent = Metric.gauge("collie.host.process.cpu.system_percent", {
  description: "System CPU utilization percent of one core over the last sample window",
});

export const eventLoopLagMs = Metric.histogram("collie.host.event_loop.lag", {
  description: "Event loop timer drift in milliseconds",
  boundaries: LAG_BOUNDARIES,
});

export const liveRunsGauge = Metric.gauge("collie.host.runs.live", {
  description: "Current number of live Runs tracked by collie-host",
});

export const tasksTotalGauge = Metric.gauge("collie.host.tasks.total", {
  description: "Current number of Task views on the board",
});

export const agentsAliveGauge = Metric.gauge("collie.host.agents.alive", {
  description: "Current number of alive agents seen by collie-host",
});

export const activeStreamsGauge = Metric.gauge("collie.host.streams.active", {
  description: "Current number of open RPC streams served by collie-host",
});

export const boardBuildDurationMs = Metric.histogram("collie.host.board.build.duration", {
  description: "Board build duration in milliseconds",
  boundaries: MS_BOUNDARIES,
});

export const boardBuildCount = Metric.counter("collie.host.board.build.count", {
  description: "Number of board builds completed",
  incremental: true,
});

export const rpcDurationMs = Metric.histogram("collie.host.rpc.duration", {
  description: "Unary RPC handling duration in milliseconds",
  boundaries: MS_BOUNDARIES,
});

export const rpcCount = Metric.counter("collie.host.rpc.count", {
  description: "Number of unary RPCs handled",
  incremental: true,
});

export const streamFirstValueMs = Metric.histogram("collie.host.stream.first_value", {
  description: "Time until a stream emits its first value in milliseconds",
  boundaries: MS_BOUNDARIES,
});

export type HostPass = "git_sync" | "tend_questions" | "reconcile_artefacts";

export const passDurationMs = Metric.histogram("collie.host.pass.duration", {
  description: "Background host pass duration in milliseconds",
  boundaries: MS_BOUNDARIES,
});

export const passCount = Metric.counter("collie.host.pass.count", {
  description: "Number of background host passes completed",
  incremental: true,
});

export const recordBoardBuild = (
  durationMs: number,
  counts: { readonly liveRuns: number; readonly tasks: number; readonly aliveAgents: number },
) =>
  Effect.all(
    [
      Metric.update(boardBuildDurationMs, Math.max(0, durationMs)),
      Metric.update(boardBuildCount, 1),
      Metric.update(liveRunsGauge, counts.liveRuns),
      Metric.update(tasksTotalGauge, counts.tasks),
      Metric.update(agentsAliveGauge, counts.aliveAgents),
    ],
    { discard: true },
  );

export const recordRpc = (rpc: string, durationMs: number) =>
  Effect.all(
    [
      Metric.update(Metric.withAttributes(rpcDurationMs, { rpc }), Math.max(0, durationMs)),
      Metric.update(Metric.withAttributes(rpcCount, { rpc }), 1),
    ],
    { discard: true },
  );

export const recordStreamFirstValue = (stream: string, durationMs: number) =>
  Metric.update(Metric.withAttributes(streamFirstValueMs, { stream }), Math.max(0, durationMs));

export const recordPass = (pass: HostPass, durationMs: number) =>
  Effect.all(
    [
      Metric.update(Metric.withAttributes(passDurationMs, { pass }), Math.max(0, durationMs)),
      Metric.update(Metric.withAttributes(passCount, { pass }), 1),
    ],
    { discard: true },
  );

export const timePass = <A, E, R>(pass: HostPass, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    return yield* effect.pipe(
      Effect.ensuring(
        Effect.flatMap(Clock.currentTimeMillis, (now) => recordPass(pass, now - started)),
      ),
    );
  });

let activeStreams = 0;

export const trackActiveStream = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  Stream.unwrap(
    Effect.suspend(() => {
      activeStreams += 1;
      return Effect.as(
        Metric.update(activeStreamsGauge, activeStreams),
        Stream.ensuring(
          stream,
          Effect.suspend(() => {
            activeStreams = Math.max(0, activeStreams - 1);
            return Metric.update(activeStreamsGauge, activeStreams);
          }),
        ),
      );
    }),
  );

export const startRuntimeMetricsSampler = (options?: {
  readonly sampleIntervalMs?: number;
  readonly lagProbeIntervalMs?: number;
}) =>
  Effect.gen(function* () {
    const sampleIntervalMs = options?.sampleIntervalMs ?? 15_000;
    const lagProbeIntervalMs = options?.lagProbeIntervalMs ?? 1000;
    let prevCpu = process.cpuUsage();
    let prevAt = yield* Clock.currentTimeMillis;

    const sampleProcess = Effect.gen(function* () {
      const mem = process.memoryUsage();
      const now = yield* Clock.currentTimeMillis;
      const elapsedMs = Math.max(1, now - prevAt);
      const diff = process.cpuUsage(prevCpu);
      prevCpu = process.cpuUsage();
      prevAt = now;
      const userPct = (diff.user / 1000 / elapsedMs) * 100;
      const systemPct = (diff.system / 1000 / elapsedMs) * 100;
      yield* Effect.all(
        [
          Metric.update(processMemoryRss, mem.rss),
          Metric.update(processMemoryHeapUsed, mem.heapUsed),
          Metric.update(processMemoryHeapTotal, mem.heapTotal),
          Metric.update(processCpuUserPercent, userPct),
          Metric.update(processCpuSystemPercent, systemPct),
        ],
        { discard: true },
      );
    });

    const sampleLag = Effect.gen(function* () {
      const before = yield* Clock.currentTimeMillis;
      yield* Effect.sleep(Duration.millis(lagProbeIntervalMs));
      const after = yield* Clock.currentTimeMillis;
      const lag = Math.max(0, after - before - lagProbeIntervalMs);
      yield* Metric.update(eventLoopLagMs, lag);
    });

    yield* sampleProcess;
    yield* Effect.forkScoped(
      syncer(
        Effect.forever(
          // oxlint-disable-next-line collie/no-host-clock -- periodic OS process memory/CPU telemetry sampler
          Effect.andThen(Effect.sleep(Duration.millis(sampleIntervalMs)), sampleProcess),
        ),
      ).pipe(Effect.ignore),
    );
    yield* Effect.forkScoped(syncer(Effect.forever(sampleLag)).pipe(Effect.ignore));
  });
