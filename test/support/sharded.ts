import { test as bunTest } from "bun:test";

const pick = (name: string, share: number, shares: number) =>
  Bun.hash.crc32(name) % shares === share;

export const shardedTest = (share: number, shares: number) => {
  const wrap =
    (target: typeof bunTest) =>
    (name: string, fn: Parameters<typeof bunTest>[1], options?: Parameters<typeof bunTest>[2]) => {
      if (pick(name, share, shares)) {
        target(name, fn, options);
      }
    };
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
  const skip = (
    name: string,
    fn: Parameters<typeof bunTest>[1],
    options?: Parameters<typeof bunTest>[2],
  ) => {
    if (pick(name, share, shares)) {
      bunTest.skip(name, fn, options);
    }
  };
  const skipIf = (condition: boolean) => wrap(bunTest.skipIf(condition));
  return Object.assign(wrap(bunTest), { each, skip, skipIf });
};
