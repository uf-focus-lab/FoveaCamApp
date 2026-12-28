// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The commands MirrorLink offers accessories.
// spec: docs/spec/application/mirror-link.md#connector

import { ConnectorError } from "@lib/connector/types";
import { EYES, type Eye } from "@lib/eyes";
import type { CapturedFrame } from "@orchestrator/capture-worker";
import type { SaveShotOptions, SavedShot } from "@orchestrator/capture-helper";
import { callerOf, type Author, type CommandContext } from "@orchestrator/runtime";
import { hostNowNs } from "@orchestrator/time-align";
import { until } from "@orchestrator/until";
import type { ConnectorCapture, FlownConfig, ScanConfig, ScanConfigPatch } from "./contract";

const FLYING_TIMEOUT_MS = 15_000;

export interface ConnectorCommandDeps {
  config(): ScanConfig;
  /** Apply an edit the way the drawer does. */
  apply(config: ScanConfig, by: Author): void;
  scanning(): boolean;
  settling(): boolean;
  /** Why an eye does not fly its settings, or null. */
  refusal(): string | null;
  /** Changes whenever an eye's scan changes. */
  revision(): string;
  /** Trigger time of the last good exposure of what the eye now flies. */
  exposedAtNs(side: Eye): bigint;
  timing(): ConnectorCapture["scan"];
  shoot(options: SaveShotOptions): Promise<SavedShot>;
}

const notScanning = () => new ConnectorError("not_scanning", "The scan is stopped.");
const settlingFault = () => new ConnectorError("settling", "The scan is still taking up an edit.");

export function createConnectorCommands(deps: ConnectorCommandDeps) {
  return {
    async getConfig(): Promise<ScanConfig> {
      return deps.config();
    },

    /** Settings are stored either way. A running scan is awaited to both eyes' first
     *  exposure after the edit settled; a stopped one takes them up at its start. */
    async setConfig(patch: ScanConfigPatch, ctx?: CommandContext): Promise<FlownConfig> {
      const current = deps.config();
      const linked = patch.linked ?? current.linked, by = callerOf(ctx);
      if (by.kind === "peer" && linked !== current.linked)
        throw new ConnectorError("refused", "Only the operator links the eyes, or unlinks them.");
      if (linked && patch.R)
        throw new ConnectorError("eyes_linked", "The eyes are linked and fly the L settings: send L only.");
      const L = { ...current.L, ...patch.L };
      deps.apply({ linked, L, R: linked ? L : { ...current.R, ...patch.R } }, by);
      let settledNs: bigint | null = null;
      await until(() => {
        if (!deps.scanning()) return true;
        if (deps.settling()) {
          settledNs = null;
          return false;
        }
        const refusal = deps.refusal();
        if (refusal) throw new ConnectorError("refused", refusal);
        const since = settledNs ??= hostNowNs();
        return EYES.every(side => deps.exposedAtNs(side) >= since);
      }, { timeoutMs: FLYING_TIMEOUT_MS, waitingFor: "exposure of the new settings", signal: ctx?.signal });
      return { ...deps.config(), flying: deps.scanning() };
    },

    /** Uses only exposures that start after the call arrives; the user's held capture stays. */
    async capture({ note }: { note?: string }, ctx?: CommandContext): Promise<ConnectorCapture> {
      if (!deps.scanning()) throw notScanning();
      if (deps.settling()) throw settlingFault();
      const revision = deps.revision();
      let scan = deps.timing();
      const { path, manifest } = await deps.shoot({
        note,
        signal: ctx?.signal,
        verify() {
          if (!deps.scanning()) throw notScanning();
          if (deps.settling() || deps.revision() !== revision) throw settlingFault();
          scan = deps.timing();
        },
      });
      const frames = (resource: string) =>
        (manifest[resource] as unknown as { frames: CapturedFrame[] }).frames;
      return {
        path,
        frames: { left: frames("left"), right: frames("right"), center: frames("center") },
        scan,
      };
    },
  };
}
