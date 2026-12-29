// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What an accessory's settings and captures wait for, and why they are refused.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clock = vi.hoisted(() => ({ ns: 0n }));
vi.mock("@orchestrator/time-align", () => ({ hostNowNs: () => clock.ns }));
import { createConnectorCommands, type ConnectorCommandDeps } from "@modules/mirror-link/connector-commands";
import { DEFAULT_SCAN_PROFILE, type ScanConfig } from "@modules/mirror-link/contract";

beforeEach(() => { clock.ns = 1000n; vi.useFakeTimers(); });
afterEach(() => void vi.useRealTimers());

const POLL_MS = 20;
const by = (kind: string, signal = new AbortController().signal) => ({ by: { kind, name: "strip" }, signal }) as any;

/** A running scan that flies its settings; `is` holds what the session would say. */
function make() {
  const profile = { ...DEFAULT_SCAN_PROFILE, scan_amp: 1 };
  const is = {
    config: { linked: true, L: profile, R: profile } as ScanConfig,
    scanning: true, settling: false, refusal: null as string | null, revision: "1", exposed: { L: 0n, R: 0n }, mode: "ellipse",
  };
  const shots: any[] = [];
  /** What happens while the shot is taken, and once it is kept. */
  const during = { shot() {}, saving() {} };
  const commands = createConnectorCommands({
    config: () => is.config, apply: config => { is.config = config; },
    scanning: () => is.scanning, settling: () => is.settling, refusal: () => is.refusal,
    revision: () => is.revision, exposedAtNs: side => is.exposed[side],
    timing: () => ({ L: { mode: is.mode }, R: null }) as any,
    async shoot(options) {
      shots.push(options);
      during.shot();
      options.verify!();
      during.saving();
      const frames = (seq: number) => ({ frames: [{ seq, timestamp_ns: String(seq) }] });
      return { path: "/shot", manifest: { left: frames(1), right: frames(2), center: frames(3) } } as any;
    },
  } satisfies ConnectorCommandDeps);
  return {
    is, shots, during, commands,
    /** The answer so far: null until there is one. */
    ask(patch: Parameters<typeof commands.setConfig>[0], ctx = by("peer")) {
      const asked = { answer: null as any };
      commands.setConfig(patch, ctx).then(config => { asked.answer = config; }, error => { asked.answer = error; });
      return asked;
    },
  };
}
const polls = (count = 1) => vi.advanceTimersByTimeAsync(count * POLL_MS);

describe("setConfig", () => {
  it("answers at once while the scan is stopped, with the settings kept", async () => {
    const { is, commands } = make();
    is.scanning = false;
    expect(await commands.setConfig({ L: { scan_amp: .5 } }, by("peer"))).toMatchObject({ flying: false, L: { scan_amp: .5 }, R: { scan_amp: .5 } });
    expect(is.config.R.scan_amp).toBe(.5);
  });

  it("answers at both eyes' first exposure after the edit settled", async () => {
    const { is, ask } = make();
    is.settling = true;
    is.exposed = { L: 5000n, R: 5000n };
    const asked = ask({ L: { scan_amp: .5 } });
    await polls();
    is.settling = false;
    clock.ns = 6000n;
    await polls(3);
    is.exposed.L = 7000n;
    await polls();
    expect(asked.answer).toBeNull();
    is.exposed.R = 7000n;
    await polls();
    expect(asked.answer).toMatchObject({ flying: true, L: { scan_amp: .5 } });
  });

  it("waits again when another edit comes before that exposure", async () => {
    const { is, ask } = make(), asked = ask({});
    is.settling = true;
    await polls();
    clock.ns = 6000n;
    is.settling = false;
    is.exposed = { L: 5000n, R: 5000n };
    await polls(2);
    expect(asked.answer).toBeNull();
    is.exposed = { L: 6000n, R: 6000n };
    await polls();
    expect(asked.answer.flying).toBe(true);
  });

  it("says why an eye does not fly the settings, that the scan was stopped, or that nothing came", async () => {
    const refused = make();
    refused.is.refusal = "L: Range";
    const first = refused.ask({});
    await polls();
    expect(first.answer).toMatchObject({ code: "refused", message: "L: Range" });
    const stopped = make(), second = stopped.ask({});
    stopped.is.scanning = false;
    await polls();
    expect(second.answer.flying).toBe(false);
    const silent = make().ask({});
    await vi.advanceTimersByTimeAsync(15_100);
    expect(silent.answer.code).toBe("timeout");
  });

  it("takes the left eye's settings alone while linked, and leaves the link to the operator", async () => {
    const { is, commands } = make();
    is.scanning = false;
    await expect(commands.setConfig({ R: { scan_amp: .5 } }, by("peer"))).rejects.toMatchObject({ code: "eyes_linked" });
    await expect(commands.setConfig({ linked: false }, by("peer"))).rejects.toMatchObject({ code: "refused" });
    expect(is.config.R.scan_amp).toBe(1);
    expect(await commands.setConfig({ linked: false, R: { scan_amp: .5 } }, by("operator"))).toMatchObject({ linked: false, L: { scan_amp: 1 }, R: { scan_amp: .5 } });
  });
});

describe("capture", () => {
  it("passes the note and answers the folder, its frames and what flew in them", async () => {
    const { is, shots, during, commands } = make();
    during.saving = () => { is.mode = "sawtooth"; is.scanning = false; };
    expect(await commands.capture({ note: "{\"seed\":1}" }, by("peer"))).toEqual({
      path: "/shot", scan: { L: { mode: "ellipse" }, R: null },
      frames: { left: [{ seq: 1, timestamp_ns: "1" }], right: [{ seq: 2, timestamp_ns: "2" }], center: [{ seq: 3, timestamp_ns: "3" }] },
    });
    expect(shots[0].note).toBe("{\"seed\":1}");
  });

  it("is refused while no scan flies what is set, before the shot or during it", async () => {
    const cases = [["not_scanning", { scanning: false }], ["settling", { settling: true }]] as const;
    for (const [code, now] of cases) {
      const before = make();
      Object.assign(before.is, now);
      await expect(before.commands.capture({}, by("peer"))).rejects.toMatchObject({ code });
      expect(before.shots).toEqual([]);
    }
    for (const [code, now] of [...cases, ["settling", { revision: "2" }]] as const) {
      const { is, during, commands } = make();
      during.shot = () => void Object.assign(is, now);
      await expect(commands.capture({}, by("peer"))).rejects.toMatchObject({ code });
    }
  });
});
