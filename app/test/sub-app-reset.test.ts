import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreMain } from "../electron/store-main";
import * as fsStore from "../orchestrator/store";
import { clearLocalPreferences } from "@lib/local";
import { wireDecode, wireEncode } from "@lib/store-codec";
import { appById } from "@lib/windows";

let storeDir: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (storeDir) await rm(storeDir, { recursive: true, force: true });
});

describe("sub-app preferences reset", () => {
  it("removes unknown disk entries and blocks old clients without touching other documents", async () => {
    storeDir = await mkdtemp(join(tmpdir(), "fovea-sub-app-reset-"));
    vi.stubEnv("FOVEA_DATA_PATH", storeDir);
    const main = new StoreMain(() => {});
    const pathsToKeep = [
      ["config"], ["mirror-link-other"], ["ui", "cal-overlay"],
      ["tmp", "calibrate-extrinsic"], ["calibration", "record"],
    ];
    const legacy = ["mirror-link", "obsolete", "deep-document"];
    await Promise.all([...pathsToKeep, legacy].map((path) => fsStore.write(path, { keep: true })));
    const deadRenderer = { id: 10, isDestroyed: () => true } as WebContents;
    const oldProcess = main.attachProcess(() => {});
    const oldWrite = {
      type: "store:req", reqId: 0, op: "write", path: ["mirror-link"],
      value: wireEncode({ obsoletePreference: true }),
    } as const;
    const sendOldWrite = () => oldProcess.handleMessage({ ...oldWrite, path: [...oldWrite.path] });
    sendOldWrite();
    oldProcess.detach();
    await main.clearPreferences(appById("mirror-link")!.preferences!.storeNamespaces!);
    sendOldWrite();
    await expect(main.patch(deadRenderer, ["mirror-link"], wireEncode([
      { key: "obsoletePreference", value: true },
    ]))).rejects.toThrow("closed");
    expect(await fsStore.read(legacy, null)).toBeNull();
    expect(await fsStore.read(["mirror-link"], null)).toBeNull();
    expect(wireDecode(await main.readOnce(["mirror-link"], wireEncode({ defaults: true }))))
      .toEqual({ defaults: true });
    for (const path of pathsToKeep) {
      expect(await fsStore.read(path, null)).toEqual({ keep: true });
    }
  });

  it("deletes all matching local keys and preserves neighboring preferences", () => {
    const keys = new Set([
      "manual-control.set-points", "manual-control.obsolete", "manual-control-other",
      "mirror-link.obsolete", "profiler.pinned",
    ]);
    clearLocalPreferences({
      get length() { return keys.size; },
      key: (index) => [...keys][index] ?? null,
      removeItem: (key) => { keys.delete(key); },
    }, appById("manual-control")!.preferences!.localStoragePrefixes!);
    expect([...keys]).toEqual(["manual-control-other", "mirror-link.obsolete", "profiler.pinned"]);
  });
});
