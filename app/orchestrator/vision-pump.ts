/** Poll only when the previous snapshot has finished processing. The reader
 * copies the latest published frame into worker-owned memory: no acquisition
 * slot or producer credit is held across the asynchronous process call. */
export async function pumpLatestFrames<T>(options: {
  running(): boolean;
  ready(): boolean;
  read(): T | "closed";
  hasFrame(frame: T): boolean;
  process(frame: T): Promise<void>;
  tick(): void;
  delay(ms: number): Promise<void>;
  idleMs: number;
  minIntervalMs?: number;
  now?: () => number;
}): Promise<void> {
  const now = options.now ?? (() => performance.now());
  while (options.running()) {
    if (!options.ready()) {
      await options.delay(options.idleMs);
      continue;
    }
    const startedAt = now();
    const frame = options.read();
    if (frame === "closed") return;
    const hasFrame = options.hasFrame(frame);
    if (hasFrame) await options.process(frame);
    options.tick();
    const elapsed = now() - startedAt;
    await options.delay(hasFrame
      ? Math.max(0, (options.minIntervalMs ?? 0) - elapsed)
      : options.idleMs);
  }
}
