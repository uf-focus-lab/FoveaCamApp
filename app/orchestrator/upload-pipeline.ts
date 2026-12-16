// Copyright (c) 2026 Yuxuan Zhang. MIT license.

// Drain outstanding replies before reporting the first error in submission order.
export async function pipeline<T>(items: readonly T[], width: number,
                                  send: (value: T, index: number) => Promise<unknown>): Promise<void> {
  if (!Number.isInteger(width) || width < 1) throw new RangeError("Invalid pipeline width");
  let cursor = 0;
  let failure: { index: number; error: unknown } | undefined;
  function fail(index: number, error: unknown) {
    if (!failure || index < failure.index) failure = { index, error };
  }
  async function worker() {
    while (!failure && cursor < items.length) {
      const index = cursor++;
      try {
        await send(items[index], index);
      } catch (error) {
        fail(index, error);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  if (failure) throw failure.error;
}
