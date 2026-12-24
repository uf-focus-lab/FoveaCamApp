// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Sampling sequences that drive the pan-tilt accessory carrying the rig: find the box of
// angles the mirrors can follow, then capture a serpentine grid inside it.
// spec: docs/spec/application/calibrate-extrinsic.md#platform-sequences

import { ConnectorError, connectorError, type SessionConnectors } from "@lib/connector/types";
import type { CommandContext } from "@orchestrator/runtime";
import { MAX_GRID_POINTS, type PlatformAngles, type PlatformBox, type PlatformSequence, type SequenceFault, type SequencePoint, type SkippedPoint } from "./contract";
import { DEFAULT_STEP_DEG, MIN_STEP_DEG, serpentine, steps, stepsWithin, type Block } from "./sequence-plan";

/** An arm ends here when the platform names no limit of its own. */
const MAX_ANGLE_DEG = 45;
const STOP_TIMEOUT_MS = 2_000;
const MOVE_LIMITS = { ackMs: 1_000, doneMs: 60_000 };
/** Faults of a move after which the platform cannot be relied on for the next one. */
const PLATFORM_LOST: readonly string[] = ["no_ack", "timeout", "busy", "peer_gone"];
const HOME: PlatformAngles = { pan: 0, tilt: 0 };

type Axis = keyof PlatformAngles;
const ARMS: readonly { axis: Axis; sign: 1 | -1 }[] = [
  { axis: "pan", sign: 1 }, { axis: "pan", sign: -1 },
  { axis: "tilt", sign: 1 }, { axis: "tilt", sign: -1 },
];

export interface PlatformSequenceDeps {
  connectors(): SessionConnectors;
  /** Why the command cannot run now, or null; `sequence` is where the last one stands. */
  blocked(command: "findLimits" | "runZigzag", sequence: PlatformSequence): Block | null;
  /** Resolves once both eyes hold their marker centred, seen after the call; rejects with a named fault. */
  settle(signal: AbortSignal): Promise<void>;
  capture(): Promise<void>;
  publish(sequence: PlatformSequence): void;
}

export function createPlatformSequence(deps: PlatformSequenceDeps) {
  let status: PlatformSequence = { phase: "idle", index: 0, grid: null, lastFault: null, box: null };
  let running: { stop: AbortController; done: Promise<unknown> } | null = null;

  function findPlatform(): { name: string; offers(command: string): boolean } {
    const platforms = deps.connectors().peers().filter(p => p.list.some(c => c.name === "moveTo"));
    if (!platforms.length) throw new ConnectorError("no_platform", "No connected accessory offers moveTo.");
    if (platforms.length > 1)
      throw new ConnectorError("ambiguous_platform", `Several accessories offer moveTo: ${platforms.map(p => p.peer).join(", ")}.`);
    const { peer, list } = platforms[0]!;
    return { name: peer, offers: command => list.some(c => c.name === command) };
  }

  function assertRunnable(command: "findLimits" | "runZigzag", step: number): void {
    if (!(step >= MIN_STEP_DEG)) throw new ConnectorError("invalid_args", `step must be at least ${MIN_STEP_DEG} degrees.`);
    const block = deps.blocked(command, status);
    if (block) throw new ConnectorError(block.code, block.message);
  }

  /** Runs one sequence at a time; a stop, a caller that leaves and a lost platform all end it by name. */
  async function run<R>(
    phase: "limits" | "zigzag",
    ctx: CommandContext | undefined,
    body: (tools: {
      platform: ReturnType<typeof findPlatform>;
      signal: AbortSignal;
      /** Move and wait until the eyes hold the markers there. */
      go(to: PlatformAngles): Promise<void>;
      /** Rethrows what ends the sequence; returns the fault of one point otherwise. */
      pointFault(error: unknown): ConnectorError;
      report(patch: Partial<PlatformSequence>): void;
    }) => Promise<R>,
  ): Promise<R> {
    const platform = findPlatform();
    const stop = new AbortController();
    const signal = ctx?.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal;
    const connected = () => deps.connectors().peers().some(p => p.peer === platform.name);

    const report = (patch: Partial<PlatformSequence>) => {
      status = { ...status, ...patch };
      deps.publish(status);
      const { grid, ...progress } = status;
      ctx?.progress?.({ ...progress, total: grid?.points.length ?? null });
    };
    let lost: ConnectorError | null = null;
    const ending = () => !connected()
      ? new ConnectorError("peer_gone", `${platform.name} disconnected.`)
      : signal.aborted ? connectorError(signal.reason) : lost;
    const pointFault = (error: unknown) => {
      const end = ending();
      if (end) throw end;
      return connectorError(error);
    };
    const go = async (to: PlatformAngles) => {
      signal.throwIfAborted();
      try {
        await deps.connectors().invoke(`${platform.name}.moveTo`, to, { ...MOVE_LIMITS, signal });
      } catch (error) {
        const fault = connectorError(error);
        if (PLATFORM_LOST.includes(fault.code)) lost = fault;
        throw fault;
      }
      await deps.settle(signal);
    };

    const work = (async () => {
      report({ phase, index: 0, grid: null, lastFault: null });
      try {
        return await body({ platform, signal, go, pointFault, report });
      } catch (error) {
        const fault = ending() ?? connectorError(error);
        report({ lastFault: { code: fault.code, message: fault.message } });
        if (platform.offers("stop") && connected())
          await deps.connectors().invoke(`${platform.name}.stop`, undefined, { doneMs: STOP_TIMEOUT_MS }).catch(() => {});
        throw fault;
      } finally {
        running = null;
        report({ phase: "idle" });
      }
    })();
    running = { stop, done: work.catch(() => {}) };
    return work;
  }

  return {
    get active() {
      return running !== null;
    },

    /** Step out from centre along each axis; the box is the last angle of each arm that both eyes held. */
    findLimits({ step = DEFAULT_STEP_DEG }: { step?: number }, ctx?: CommandContext): Promise<PlatformBox> {
      assertRunnable("findLimits", step);
      return run("limits", ctx, async ({ platform, signal, go, pointFault, report }) => {
        report({ box: null });
        const limits = platform.offers("limits")
          ? await deps.connectors().invoke<PlatformBox>(`${platform.name}.limits`, undefined, { doneMs: STOP_TIMEOUT_MS, signal })
          : null;
        const box: PlatformBox = { pan: [0, 0], tilt: [0, 0] };
        let index = 0;
        for (const { axis, sign } of ARMS) {
          await go(HOME);
          const end = limits ? Math.abs(limits[axis][sign > 0 ? 1 : 0]) : MAX_ANGLE_DEG;
          for (let move = 1; move <= stepsWithin(end, step); move++) {
            const angle = sign * Math.min(move * step, end);
            report({ index: ++index });
            try {
              await go({ ...HOME, [axis]: angle });
            } catch (error) {
              const { code, message } = pointFault(error);
              report({ lastFault: { code, message } });
              break;
            }
            box[axis][sign > 0 ? 1 : 0] = angle;
          }
        }
        await go(HOME);
        report({ box });
        return box;
      });
    },

    /** Capture a serpentine grid over the box; a point that fails is skipped with its fault. */
    runZigzag(
      { cols, rows, step = DEFAULT_STEP_DEG }: { cols: number; rows: number; step?: number },
      ctx?: CommandContext,
    ): Promise<{ captured: number; skipped: SkippedPoint[] }> {
      if (![cols, rows].every(n => Number.isInteger(n) && n >= 1))
        throw new ConnectorError("invalid_args", "cols and rows must be whole numbers from 1.");
      if (cols * rows > MAX_GRID_POINTS) throw new ConnectorError("invalid_args", `A grid has at most ${MAX_GRID_POINTS} points.`);
      assertRunnable("runZigzag", step);
      const box = status.box!;
      return run("zigzag", ctx, async ({ go, pointFault, report }) => {
        const points: SequencePoint[] = serpentine(box, cols, rows).map(at => ({ ...at, state: "pending" }));
        const skipped: SkippedPoint[] = [];
        report({ index: 1, grid: { cols, rows, points } });
        let at: PlatformAngles | null = null;
        for (const [i, { pan, tilt }] of points.entries()) {
          const point = { pan, tilt };
          let fault: SequenceFault | undefined;
          try {
            // The eyes find a lost marker again only at centre, and lose one that jumps.
            if (!at) await go(at = HOME);
            for (const via of steps(at, point, step)) await go(at = via);
            await deps.capture();
          } catch (error) {
            const { code, message } = pointFault(error);
            fault = { code, message };
            skipped.push({ index: i + 1, ...point, fault });
            at = null;
          }
          points[i] = fault ? { ...point, state: "skipped", fault } : { ...point, state: "sampled" };
          report({
            index: Math.min(i + 2, points.length),
            grid: { cols, rows, points: [...points] },
            ...(fault && { lastFault: fault }),
          });
        }
        return { captured: points.length - skipped.length, skipped };
      });
    },

    /** Ends the running sequence and waits for it; samples stay. */
    async stop(reason = "The sequence was stopped."): Promise<void> {
      running?.stop.abort(new ConnectorError("stopped", reason));
      await running?.done;
    },

    reset(): void {
      status = { ...status, phase: "idle", index: 0, grid: null, lastFault: null, box: null };
    },
  };
}
