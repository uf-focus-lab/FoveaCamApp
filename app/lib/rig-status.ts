// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The rig as main tells it to the Welcome window, which reads no store: the controller the probe
// lists, how the host last saw it, and the calibration of each connected camera.
// spec: docs/spec/application/windows.md#welcome

import { decodeRecord, ROLES, slotOf, type BindingPayload, type CameraRole } from "./calibration-codec.js";
import { enumerateRecords, type CalStore } from "./calibration-data.js";
import { activeRecord, datapointCount, type CalibrationRecord } from "./calibration-records.js";
import { getCameraKey, ROLE, type Role } from "./camera-config.js";
import { cameraSerialNumber, HOST_COPY_STORE, LAST_BINDING_STORE, LAST_SEEN_STORE, type LastSeen } from "./controller-calibration.js";
import type { ProbeCamera, ProbeController } from "./orchestrator/probe.js";

/** What the last seen controller holds for a camera, against the record in force here; a number is the
 *  serial of the other camera it is bound to. */
export type Stored = "same" | "differs" | "none" | number;
export type CameraCalibration = {
  record: { created: string; count: number; computed: boolean } | null;
  /** Null when no controller was seen. */
  stored: Stored | null;
};
export type RigStatus = {
  /** Live; null while it is not known. */
  controller: ProbeController | null;
  /** The host's copy of the listed controller, or of the one last seen. */
  seen: ({ serial: string } & Partial<LastSeen>) | null;
  /** By role, for each camera connected. */
  cameras: Partial<Record<Role, CameraCalibration>>;
};
export type Binding = Pick<BindingPayload, "serials" | "records">;

/** The first camera of each role, and every other one. */
export function rigCameras(cameras: readonly ProbeCamera[]): { byRole: Partial<Record<Role, ProbeCamera>>; others: ProbeCamera[] } {
  const byRole: Partial<Record<Role, ProbeCamera>> = {}, others: ProbeCamera[] = [];
  for (const camera of cameras) {
    const role = camera.role as Role;
    if (role in ROLE && !byRole[role]) byRole[role] = camera;
    else others.push(camera);
  }
  return { byRole, others };
}

function stored(role: CameraRole, camera: ProbeCamera, record: CalibrationRecord | null, binding: Binding): Stored {
  const bound = binding.serials[ROLES.indexOf(role)] ?? 0;
  if (bound !== cameraSerialNumber(camera.serial)) return bound || "none";
  const id = binding.records[slotOf(role === "C" ? "camera" : "steering", role)];
  return !id ? "none" : id === record?.id ? "same" : "differs";
}

export function rigStatus(
  cameras: readonly ProbeCamera[],
  controller: ProbeController | null,
  records: readonly CalibrationRecord[],
  seen: RigStatus["seen"],
  binding: Binding | null,
): RigStatus {
  const { byRole } = rigCameras(cameras);
  const calibration = (Object.entries(byRole) as [Role, ProbeCamera][]).map(([role, camera]) => {
    const record = activeRecord(records, getCameraKey(camera), role === "C" ? "intrinsic" : "extrinsic");
    return [role, {
      record: record && { created: record.outer.created, count: datapointCount(record), computed: !!record.inner.computed },
      stored: binding && stored(role, camera, record, binding),
    }];
  });
  return { controller, seen, cameras: Object.fromEntries(calibration) };
}

type Reader = Pick<CalStore, "list" | "read">;

async function lastBinding(store: Reader, controller: string): Promise<Binding | null> {
  const id = await store.read<string | null>([LAST_BINDING_STORE, controller], null);
  const bytes = id && (await store.read<Record<string, string>>([HOST_COPY_STORE, controller], {}))[id];
  if (!bytes) return null;
  const { header, payload } = decodeRecord(Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)));
  return header.kind === "binding" ? (payload as BindingPayload | null) : null;
}

/** The host's copy of this controller; without one listed, of the latest seen. Null when it knows none,
 *  or two and not which came last. */
export async function lastController(store: Reader, serial: string | null): Promise<{ seen: NonNullable<RigStatus["seen"]>; binding: Binding | null } | null> {
  const known = [...new Set([...await store.list(LAST_SEEN_STORE), ...await store.list(LAST_BINDING_STORE)])];
  const states = await Promise.all(known.map(async (one) => ({ serial: one, ...(await store.read<LastSeen | null>([LAST_SEEN_STORE, one], null)) })));
  const seen = serial
    ? states.find((state) => state.serial === serial)
    : states.length === 1 ? states[0] : states.filter((state) => state.at).sort((a, b) => b.at!.localeCompare(a.at!))[0];
  return seen ? { seen, binding: await lastBinding(store, seen.serial) } : null;
}

export async function readRigStatus(store: Reader, cameras: readonly ProbeCamera[], controller: ProbeController | null): Promise<RigStatus> {
  const [records, last] = await Promise.all([enumerateRecords(store), lastController(store, controller?.serial ?? null)]);
  return rigStatus(cameras, controller, records, last?.seen ?? null, last?.binding ?? null);
}
