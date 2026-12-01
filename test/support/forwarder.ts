#!/usr/bin/env bun

import { connect } from "node:net";

const path = process.env.COLLIE_FAKE_SOCKET ?? "";
let reply = "";

const fail = (why: string) => {
  process.stderr.write(
    `fake ${process.argv[2] ?? ""}: no test process answers on ${path}: ${why}\n`,
  );
  process.exitCode = 70;
};

const socket = connect(path);
socket.setEncoding("utf8");
socket.on("connect", () => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  const call = JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env,
  });
  socket.end(`${call}\n`);
});
socket.on("data", (chunk) => {
  reply += chunk;
});
socket.on("error", (error: NodeJS.ErrnoException) => fail(error.code ?? error.message));
socket.on("close", (hadError) => {
  if (hadError) {
    return;
  }
  try {
    const answer: unknown = JSON.parse(reply);
    if (
      answer === null ||
      typeof answer !== "object" ||
      !("code" in answer) ||
      !("stdout" in answer) ||
      !("stderr" in answer) ||
      typeof answer.code !== "number" ||
      typeof answer.stdout !== "string" ||
      typeof answer.stderr !== "string"
    ) {
      return fail("it closed without an answer");
    }
    process.stderr.write(answer.stderr);
    process.stdout.write(answer.stdout);
    process.exitCode = answer.code;
  } catch {
    return fail("it closed without an answer");
  }
});
