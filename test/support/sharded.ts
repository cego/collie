import { test as bunTest } from "bun:test";

const pick = (name: string, share: number, shares: number) =>
  Bun.hash.crc32(name) % shares === share;

export const shardedTest = (share: number, shares: number) => {
  // WARNING: preserves bun:test's overloaded test.each signature while filtering by test name hash.
  const each = ((cases: ReadonlyArray<unknown>) => {
    const inner = bunTest.each(cases);
    return (
      name: string,
      fn: Parameters<typeof inner>[1],
      options?: Parameters<typeof inner>[2],
    ) => {
      if (pick(name, share, shares)) {
        inner(name, fn, options);
      }
    };
  }) as typeof bunTest.each;
  return Object.assign(
    (name: string, fn: Parameters<typeof bunTest>[1], options?: Parameters<typeof bunTest>[2]) => {
      if (pick(name, share, shares)) {
        bunTest(name, fn, options);
      }
    },
    { each },
  );
};
