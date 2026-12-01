import { dlopen, FFIType, ptr } from "bun:ffi";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect } from "effect";

const CTL_KERN = 1;
const KERN_ARGMAX = 8;
const KERN_PROCARGS2 = 49;

const open = () =>
  dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
      returns: FFIType.i32,
    },
    getsid: { args: [FFIType.i32], returns: FFIType.i32 },
  }).symbols;
let opened: ReturnType<typeof open> | undefined;
const libSystem = () => (opened ??= open());

// WARNING: KERN_PROCARGS2 is argc, the executable's path NUL-padded to 8 bytes, then argv and the environment, each NUL-ended; argv[0] may be empty, so the padding is measured, never skipped.
export const procArgsOf = (bytes: Uint8Array, names: ReadonlyArray<string>) => {
  const pathEnd = bytes.indexOf(0, 4);
  if (bytes.length < 4 || pathEnd === -1) {
    return null;
  }
  const argvAt = 4 + Math.ceil((pathEnd - 3) / 8) * 8;
  if (argvAt > bytes.length || bytes.subarray(pathEnd, argvAt).some((byte) => byte !== 0)) {
    return null;
  }
  const argc = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(0, true);
  const decoder = new TextDecoder();
  const executable = decoder.decode(bytes.subarray(4, pathEnd));
  const after = Str.split(decoder.decode(bytes.subarray(argvAt)), "\0").slice(argc);
  const end = after.indexOf("");
  const bound: Record<string, string> = {};
  for (const entry of end === -1 ? after : after.slice(0, end)) {
    const at = Option.getOrElse(pipe(entry, Str.indexOf("=")), () => -1);
    const name = pipe(entry, Str.slice(0, at));
    if (at > 0 && names.includes(name)) {
      bound[name] = pipe(entry, Str.slice(at + 1));
    }
  }
  return { executable, bound };
};

const readProcArgs = (pid: number) => {
  const { sysctl } = libSystem();
  const argmaxName = new Int32Array([CTL_KERN, KERN_ARGMAX]);
  const argmax = new Int32Array(1);
  const argmaxSize = new BigUint64Array([4n]);
  if (sysctl(ptr(argmaxName), 2, ptr(argmax), ptr(argmaxSize), null, 0) !== 0) {
    return null;
  }
  const name = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
  const buffer = new Uint8Array(argmax[0]!);
  const size = new BigUint64Array([BigInt(buffer.length)]);
  return sysctl(ptr(name), 3, ptr(buffer), ptr(size), null, 0) === 0
    ? buffer.subarray(0, Number(size[0]))
    : null;
};

export const darwinProcArgs = (pid: number, names: ReadonlyArray<string>) =>
  Effect.try(() => {
    const bytes = readProcArgs(pid);
    return bytes === null ? null : procArgsOf(bytes, names);
  }).pipe(Effect.orElseSucceed(() => null));

export const darwinSession = (pid: number) =>
  Effect.try(() => libSystem().getsid(pid)).pipe(
    Effect.map((session) => (session < 0 ? null : session)),
    Effect.orElseSucceed(() => null),
  );
