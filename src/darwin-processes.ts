import { dlopen, FFIType, ptr } from "bun:ffi";
import * as Arr from "effect/Array";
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

// WARNING: the kernel's KERN_PROCARGS2 is argc, the executable's path, padding, argv, then the environment, each NUL-ended.
export const procArgsOf = (bytes: Uint8Array, names: ReadonlyArray<string>) => {
  if (bytes.length < 4) {
    return null;
  }
  const argc = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(0, true);
  const [executable, ...rest] = Str.split(new TextDecoder().decode(bytes.subarray(4)), "\0");
  const first = Arr.findFirstIndex(rest, (one) => one !== "");
  if (executable === undefined || Option.isNone(first)) {
    return null;
  }
  const after = rest.slice(first.value + argc);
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
