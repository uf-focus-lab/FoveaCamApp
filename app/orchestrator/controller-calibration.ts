// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Calibration on the controller, wired to the rest of the orchestrator: the
// host copy in the config store, the open cameras' roles, the loader's view of
// valid stored records, and the writers calibration apps call on save.
// spec: docs/spec/orchestration/calibration-store.md

import type { MirrorRecord } from "core/Motion";
import type { CameraCalibration } from "core/Vision";
import { Undistort } from "core/Vision";
import type { Point2d } from "core/Geometry";
import type { PointingDrift } from "@lib/pointing-drift";
import type { CameraInfo } from "@lib/orchestrator/contracts";
import {
  ROLES,
  slotOf,
  type CameraPayload,
  type CameraRole,
  type DecodedRecord,
  type MirrorPayload,
  type RecordInput,
  type RigPayload,
  type SteeringPayload,
} from "@lib/calibration-codec";
import {
  cameraCalibrationFrom,
  cameraPayload,
  cameraSerialNumber,
  HOST_COPY_STORE,
  LAST_BINDING_STORE,
  LAST_SEEN_STORE,
  mirrorPayload,
  mirrorRecordFrom,
  rigConfigFrom,
  rigPayload,
  steeringFrom,
  steeringPayload,
  type RigInputs,
  type StoredExtrinsic,
  type SteeringFitInput,
} from "@lib/controller-calibration";
import type { ConversionInputs } from "@lib/coordinate-conversions";
import { activeControllerStore, derivedRecordId, type ControllerStore, type HostCopy, type PendingWrites } from "./controller-store.js";
import { cameraConfigPath, listCameraInfo } from "./camera.js";
import { list, read, write } from "./store-hub.js";
import { EXTRINSIC_STORE, INTRINSIC_STORE, isRecordId } from "@lib/calibration-records";
import { MIRROR_DYNAMICS_STORE } from "@lib/mirror-dynamics";
import { finishCommit } from "@lib/store-commit";

export const PENDING_STORE = "controller-pending";

/** The host copy in the config store: `["controller-records", <serial>]`. */
export const storeHubHostCopy: HostCopy = {
  load: async controller => ({ ...(await read<Record<string, string>>([HOST_COPY_STORE, controller], {})) }),
  save: (controller, records) => write([HOST_COPY_STORE, controller], records),
  loadLastBinding: controller => read<string | null>([LAST_BINDING_STORE, controller], null),
  saveLastBinding: (controller, id) => write([LAST_BINDING_STORE, controller], id),
  saveLastSeen: (controller, seen) => write([LAST_SEEN_STORE, controller], seen),
  async loadPending(controller) {
    await finishCommit({ read, write });
    return read<PendingWrites | null>([PENDING_STORE, controller], null);
  },
  savePending: (controller, writes) => write([PENDING_STORE, controller], writes),
};

/** IDs of the local calibration records: intrinsic, extrinsic and mirror
 *  dynamics profiles. */
export async function localRecordIds(): Promise<Set<string>> {
  const names = await Promise.all([list(INTRINSIC_STORE), list(EXTRINSIC_STORE), list(MIRROR_DYNAMICS_STORE, "profiles")]);
  return new Set(names.flat().filter(isRecordId));
}

/** Serials of the connected cameras by stored role, as BIND takes them. */
export async function openRoleSerials(
  cameras: () => Promise<CameraInfo[]> = listCameraInfo,
): Promise<Record<CameraRole, number | null>> {
  const out: Record<CameraRole, number | null> = { L: null, R: null, C: null };
  for (const info of await cameras()) {
    const { role } = await read<{ role?: string }>(cameraConfigPath(info), {});
    if ((role === "L" || role === "R" || role === "C") && out[role] === null) out[role] = cameraSerialNumber(info.serial);
  }
  return out;
}

export type StoredConversions = {
  LE?: StoredExtrinsic;
  RE?: StoredExtrinsic;
  CI?: { undistort: Undistort | null; calibration: CameraCalibration };
  config: Partial<ConversionInputs["config"]>;
  mirror: [MirrorRecord, MirrorRecord] | null;
  /** The host records its Steering and Camera C records were made from. */
  from: Partial<Record<CameraRole, string>>;
};

/** The valid stored records for these cameras by slot, BINDing the cameras first
 *  when the last BIND named others; null when there are none. */
export async function boundRecordsFor(cameras: Record<CameraRole, string>, store: ControllerStore | null = activeControllerStore()): Promise<Map<number, DecodedRecord> | null> {
  if (!store) return null;
  const serials = { L: cameraSerialNumber(cameras.L), R: cameraSerialNumber(cameras.R), C: cameraSerialNumber(cameras.C) };
  const sent = store.openSerials();
  if (!sent || ROLES.some(role => sent[role] !== serials[role])) await store.bind(serials);
  const records = store.validRecords();
  const bound = store.boundSerials();
  return records && bound && ROLES.every(role => bound[role] === serials[role]) ? records : null;
}

/** The valid stored calibration for these cameras; null when there is none. */
export async function storedCalibrationFor(
  cameras: Record<CameraRole, string>,
  store: ControllerStore | null = activeControllerStore(),
): Promise<StoredConversions | null> {
  const records = await boundRecordsFor(cameras, store);
  if (!records) return null;
  const payload = <T>(kind: Parameters<typeof slotOf>[0], subject: Parameters<typeof slotOf>[1]) =>
    records.get(slotOf(kind, subject))?.payload as T | undefined;
  const out: StoredConversions = { config: {}, mirror: null, from: {} };
  for (const role of ["L", "R"] as const) {
    const steering = payload<SteeringPayload>("steering", role);
    if (!steering) continue;
    const { A2V, V2A, A2H, magnification, drift } = steeringFrom(steering);
    out[role === "L" ? "LE" : "RE"] = { A2V, V2A, A2H, ...(magnification ? { magnification } : {}) };
    out.config[role === "L" ? "drift_l" : "drift_r"] = drift;
    out.from[role] = records.get(slotOf("steering", role))!.header.id;
  }
  const camera = payload<CameraPayload>("camera", "C");
  if (camera) {
    const calibration = cameraCalibrationFrom(camera);
    out.CI = { undistort: new Undistort(calibration), calibration };
    out.from.C = records.get(slotOf("camera", "C"))!.header.id;
  }
  const rig = payload<RigPayload>("rig", "rig");
  if (rig) {
    const config = rigConfigFrom(rig);
    for (const [k, v] of Object.entries(config)) if (v !== undefined) (out.config as Record<string, unknown>)[k] = v;
  }
  const mirrorL = payload<MirrorPayload>("mirror", "L");
  const mirrorR = payload<MirrorPayload>("mirror", "R");
  if (mirrorL && mirrorR) out.mirror = [mirrorRecordFrom(mirrorL), mirrorRecordFrom(mirrorR)];
  return out;
}

// ---- writers -------------------------------------------------------------------

/** A calibration result to store on the controller. `id` is the host record's
 *  ID; results without a host record get one by the same hashing rule.
 *  `camera` is the serial of the camera the result belongs to. */
export type ControllerResult =
  | { kind: "steering"; role: "L" | "R"; camera: string; id?: string; fit: SteeringFitInput; drift?: PointingDrift | null; magnification?: number | null }
  | { kind: "camera"; role: CameraRole; camera: string; id?: string; calibration: Pick<CameraCalibration, "sensor_size" | "camera_matrix" | "dist_coeffs"> }
  | { kind: "rig"; id?: string; config: RigInputs }
  | { kind: "mirror"; role: "L" | "R"; camera?: string; id?: string; record: MirrorRecord };

export async function controllerRecord(result: ControllerResult): Promise<RecordInput> {
  const base = (() => {
    switch (result.kind) {
      case "steering":
        return { kind: "steering" as const, subject: result.role, payload: steeringPayload(result.fit, result.drift, result.magnification) };
      case "camera":
        return { kind: "camera" as const, subject: result.role, payload: cameraPayload(result.calibration) };
      case "rig":
        return { kind: "rig" as const, subject: "rig" as const, payload: rigPayload(result.config) };
      case "mirror":
        return { kind: "mirror" as const, subject: result.role, payload: mirrorPayload(result.record) };
    }
  })();
  const camera = "camera" in result && result.camera ? cameraSerialNumber(result.camera) : 0;
  const id = result.id ?? (await derivedRecordId(base));
  return { ...base, id, cameraSerial: camera } as RecordInput;
}

/** Stores calibration results on the connected controller with a binding that
 *  names them; while the drivers are on they wait for the next disable. */
export async function saveToController(
  results: ControllerResult[],
  store: ControllerStore | null = activeControllerStore(),
): Promise<"saved" | "pending"> {
  if (!store) throw new Error("No controller connected");
  const records = await Promise.all(results.map(controllerRecord));
  const serials: Partial<Record<CameraRole, number>> = {};
  for (const r of records) if (r.subject !== "rig" && r.cameraSerial) serials[r.subject] = r.cameraSerial;
  return store.saveOrDefer(records, serials);
}
