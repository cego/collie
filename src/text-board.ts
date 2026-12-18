import * as Arr from "effect/Array";
import { Stream } from "effect";
import { CONNECTION_NAMES } from "./connection-model";
import type { ConnectionAlert } from "./connection-model";

const alertLine = (alert: ConnectionAlert) =>
  `!! ${CONNECTION_NAMES[alert.id]} connection ${alert.state}: ${alert.detail} · Fix: ${alert.fix}`;

export const connectionAlertStrip = (alerts: ReadonlyArray<ConnectionAlert>) =>
  Arr.join(Arr.map(alerts, alertLine), "\n");

export const textBoard = (
  taskLines: ReadonlyArray<string>,
  alerts: ReadonlyArray<ConnectionAlert>,
) => {
  const board = taskLines.length === 0 ? "nothing on the board" : Arr.join(taskLines, "\n");
  const strip = connectionAlertStrip(alerts);
  return strip === "" ? board : `${strip}\n\n${board}`;
};

export const textBoardStream = <E>(
  taskLines: ReadonlyArray<string>,
  alerts: Stream.Stream<ReadonlyArray<ConnectionAlert>, E>,
) => Stream.map(alerts, (active) => textBoard(taskLines, active));
