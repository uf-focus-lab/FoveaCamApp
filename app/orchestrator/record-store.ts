// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// How a calibration app saves a record in the config store.
// spec: docs/spec/application/calibration.md#calibration-records

import { addAssociation, makeRecord, recordId, recordStore, type Association, type CalibrationRecord, type RecordInner } from "@lib/calibration-records";
import { read, write } from "./store-hub.js";

/** Saves `inner` under its content hash, bound to a camera; a record already there only gains the binding. Returns the ID. */
export async function saveRecord(inner: RecordInner, association: Association, label?: string): Promise<string> {
  const id = await recordId(inner), path = [recordStore(inner.kind), id];
  const existing = await read<CalibrationRecord | null>(path, null);
  await write(path, existing?.inner ? addAssociation(existing, association)
    : await makeRecord(inner, { created: new Date().toISOString(), associations: [association], ...(label && { label }) }));
  return id;
}
