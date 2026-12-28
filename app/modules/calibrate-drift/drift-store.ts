// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The drift an eye's marker shows, and where it is stored: with the steering it was measured on.
// spec: docs/spec/application/calibration.md#drift

import type { Point2d } from "core/Geometry";
import { slotOf } from "@lib/calibration-codec";
import { ConnectorError } from "@lib/connector/types";
import type { SteeringFitInput } from "@lib/controller-calibration";
import type { ExtrinsicConversions } from "@lib/coordinate-conversions";
import type { Eye } from "@lib/eyes";
import { driftBetween, type EyeDrifts, type PointingDrift } from "@lib/pointing-drift";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { boundRecordsFor, saveToController, type ControllerResult } from "@orchestrator/controller-calibration";
import { activeRecord } from "@orchestrator/record-store";
import { update } from "@orchestrator/store-hub";

type Rig = Pick<CalibratedTriple, "leases" | "inputs" | "configPath">;
type Steering = { ids: Record<Eye, string | undefined>; hosts: boolean };

function steeringFit(c: ExtrinsicConversions): SteeringFitInput | null {
  const coefficients = (m: object) => "expansions" in m && "parameters" in m;
  return coefficients(c.A2V) && coefficients(c.V2A) && coefficients(c.A2H) ? (c as unknown as SteeringFitInput) : null;
}

/** The steering records the drift was measured on. `hosts`: they are the ones the host keeps. */
async function steeringInForce({ leases: { L, C, R } }: Rig): Promise<Steering> {
  const bound = await boundRecordsFor({ L: L.camera.serial, C: C.camera.serial, R: R.camera.serial }).catch(() => null);
  const [l, r] = await Promise.all([L, R].map(async ({ camera }) => (await activeRecord("extrinsic", camera))?.id));
  return steeringOf({ L: bound?.get(slotOf("steering", "L"))?.header.id, R: bound?.get(slotOf("steering", "R"))?.header.id }, { L: l, R: r });
}

/** The controller's record before the host's, for each eye. */
export function steeringOf(controller: Steering["ids"], host: Steering["ids"]): Steering {
  const ids = { L: controller.L ?? host.L, R: controller.R ?? host.R };
  return { ids, hosts: (!host.L || host.L === ids.L) && (!host.R || host.R === ids.R) };
}

/** Both eyes' steering with this drift, as the controller stores them. */
export function steeringResults({ leases, inputs }: Rig, ids: Steering["ids"], drift: EyeDrifts): ControllerResult[] {
  return (["L", "R"] as const).map((role) => {
    const conversions = role === "L" ? inputs.LE : inputs.RE, fit = steeringFit(conversions), id = ids[role];
    if (!fit || !id) throw new Error(`no extrinsic record for ${role}`);
    return {
      kind: "steering", role, camera: leases[role].camera.serial, id, fit,
      drift: drift[role] ?? undefined, magnification: conversions.magnification ?? null,
    };
  });
}

const STORE = { steeringInForce, update, saveToController };

/** Stores the drift with the steering it was measured on. The triple config is the local
 *  copy: the host's drift goes with the host's steering; measured on another, it goes to
 *  the controller alone. `warn` hears of a controller that did not take its copy. */
export async function storeDrift(triple: Rig, next: EyeDrifts, warn: (text: string) => void, store: typeof STORE = STORE): Promise<void> {
  const { ids, hosts } = await store.steeringInForce(triple);
  if (hosts) await store.update(triple.configPath, { drift_l: next.L, drift_r: next.R });
  try {
    await store.saveToController(steeringResults(triple, ids, next));
  } catch (error) {
    const { message } = error as Error;
    if (!hosts) throw new ConnectorError("not_saved", `The controller did not take the drift: ${message}`);
    warn(`Saved locally; controller copy not written: ${message}`);
  }
}

/** One marker says nothing about the roll: the saved one stands. */
export function markerDrift(marker: Point2d | null, raw: Point2d | null, saved: PointingDrift | null): PointingDrift | null {
  return marker && raw ? driftBetween(marker, raw, saved?.roll) : null;
}

/** What Update stores: the eyes of `role` whose tracker is locked, else the saved values. */
export function updatedDrifts(role: "L" | "R" | "ALL", locked: Record<Eye, boolean>, measured: EyeDrifts, saved: EyeDrifts): EyeDrifts {
  const of = (eye: Eye) => ((role === eye || role === "ALL") && locked[eye] ? measured[eye] : saved[eye]);
  return { L: of("L"), R: of("R") };
}
