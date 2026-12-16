import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createInstanceCaptureSpool } from "../electron/instance-capture-spool";
import { createCheckerCollections } from "@modules/mirror-link/checker-collections";
import type { CaptureAttachment } from "@orchestrator/capture-helper";

describe("utility-process capture spool ownership", () => {
  it("reclaims populated child files on exit without waiting for blocked session drain", async () => {
    const base = await mkdtemp(join(tmpdir(), "instance-capture-test-"));
    const cleanupError = vi.fn();
    const spool = createInstanceCaptureSpool(cleanupError, base);
    const other = createInstanceCaptureSpool(cleanupError, base);
    const child = new EventEmitter();
    const collections = createCheckerCollections(() => {}, spool.path);
    let unblock!: () => void;
    const didDrain = vi.fn();
    const drain = new Promise<void>(resolve => { unblock = resolve; });
    const teardown = drain.then(() => collections.close()).then(didDrain);
    let attachment: CaptureAttachment | null = null;
    try {
      const exported = join(base, "saved");
      await mkdir(exported);
      await writeFile(join(exported, "capture.raw"), "saved capture");
      await writeFile(join(other.path, "active.raw"), "different instance");
      attachment = await collections.collect([{
        side: "L", count: 1, metadata: {},
        current: () => true,
        sample: async () => ({
          role: "L", channels: 4, pixels: Uint8Array.of(1, 2, 3, 255),
          readout: { ok: true, cells: [], source: {
            contextId: "checker", layoutId: 1, width: 1, height: 1,
            originX: 0, originY: 0, seq: 1, seqExact: "1",
          } },
        }),
      }]);
      const [collection] = await readdir(spool.path);
      expect(await readdir(join(spool.path, collection!, "checker-L"))).toContain("01.png");
      const classifyExit = vi.fn();
      spool.watchExit(child, classifyExit);
      child.emit("exit", 1);

      expect(classifyExit).toHaveBeenCalledWith(1);
      expect(didDrain).not.toHaveBeenCalled();
      await expect(readdir(spool.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(exported, "capture.raw"), "utf8")).toBe("saved capture");
      expect(await readFile(join(other.path, "active.raw"), "utf8")).toBe("different instance");
      expect(cleanupError).not.toHaveBeenCalled();
    } finally {
      attachment?.release();
      unblock();
      await teardown;
      spool.dispose();
      other.dispose();
      await rm(base, { recursive: true, force: true });
    }
  });
});
