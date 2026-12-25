// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// How a calibration app saves a record in the config store.
// spec: docs/spec/application/calibration.md#calibration-records

import { addAssociation, isRecordId, makeRecord, orderRecordsLatestFirst, recordId, recordStore, type Association, type CalibrationRecord, type RecordInner } from "@lib/calibration-records";
import { getCameraKey } from "@lib/camera-config";
import { list, read, write } from "./store-hub.js";

/** Saves `inner` under its content hash, bound to a camera; a record already there only gains the binding. Returns the ID. */
export async function saveRecord(inner: RecordInner, association: Association): Promise<string> {
  const id = await recordId(inner), path = [recordStore(inner.kind), id];
  const existing = await read<CalibrationRecord | null>(path, null);
  await write(path, existing?.inner ? addAssociation(existing, association)
    : await makeRecord(inner, { created: new Date().toISOString(), associations: [association] }));
  return id;
}

/** The record in force for a camera: its newest that has data. */
export async function activeRecord(kind: RecordInner["kind"], camera: Parameters<typeof getCameraKey>[0]): Promise<CalibrationRecord | null> {
  const store = recordStore(kind), cameraKey = getCameraKey(camera);
  const records = await Promise.all((await list(store)).filter(isRecordId).map(id => read<CalibrationRecord | null>([store, id], null)));
  return orderRecordsLatestFirst(records.filter((r): r is CalibrationRecord => r?.inner?.kind === kind
    && r.outer.associations.some(a => a.cameraKey === cameraKey) && (r.inner.kind !== "extrinsic" || r.inner.dataset.length > 0)))[0] ?? null;
}
