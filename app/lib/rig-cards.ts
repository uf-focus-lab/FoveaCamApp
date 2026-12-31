// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The Welcome window's card for each part of the rig, from the probe's cameras and main's status.
// spec: docs/spec/application/windows.md#welcome

import { ROLE, type Role } from "./camera-config.js";
import type { ProbeCamera } from "./orchestrator/probe.js";
import { rigCameras, type CameraCalibration, type RigStatus, type Stored } from "./rig-status.js";

export type PartId = Role | "controller";
/** In the order of their cards: the upper two, then the lower two. */
export const PARTS: readonly PartId[] = ["R", "controller", "C", "L"];

/** `null`: not known. */
export type Found = boolean | null;
export type Row = {
  label: string;
  value: string;
  state?: "ok" | "idle" | "warning";
  /** Not live: from the controller as the host last saw it. */
  seen?: boolean;
  title?: string;
};
export type Card = { part: PartId; name: string; found: Found; title: string; rows: Row[] };

const NONE = "—";
/** The record that a card names. */
const KIND: Record<Role, string> = { L: "Extrinsic", C: "Intrinsic", R: "Extrinsic" };
const foundTitle = (found: Found) => (found === null ? "Not known" : found ? "Found" : "Not found");

/** `2026-12-30 17:44`, local time. */
function minute(iso: string): string {
  const at = new Date(iso), two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** A row of the controller as last seen, with when that was. */
function seenRow(seen: RigStatus["seen"], label: string, value: string | undefined, state?: Row["state"], detail?: string | null): Row {
  if (!seen || !value) return { label, value: NONE };
  const when = `Last seen ${seen.at ? minute(seen.at) : "at an unknown time"}`;
  return { label, value, state, seen: true, title: detail ? `${when}: ${detail}` : when };
}

/** What the controller last seen holds for this camera, against the record in force here. */
function storedRow(role: Role, camera: CameraCalibration | undefined, seen: RigStatus["seen"]): Row {
  const label = "On controller", kind = KIND[role], stored: Stored | null = camera?.stored ?? null;
  const row = (value: string, state: Row["state"], detail: string) => seenRow(seen, label, value, state, detail);
  const ours = camera?.record ? `this computer's of ${camera.record.created.slice(0, 10)}` : "none on this computer", save = `save a new ${kind} calibration`;
  if (stored === null) return { label, value: NONE };
  if (typeof stored === "number") return row(`for ${stored}`, "warning", `bound to camera ${stored} as ${role} · Settings, Controller, Binding gives the role to this one`);
  if (stored === "none") return row("none", "idle", `no ${kind} for this camera · ${save} to write one`);
  return stored === "same" ? row("same", "ok", `the same ${kind} as here`) : row("differs", "warning", `another ${kind} than ${ours} · a waiting copy is taken once an app has the mirror output off, else ${save}`);
}

function recordRow(role: Role, camera: CameraCalibration | undefined): Row {
  const label = KIND[role];
  if (!camera) return { label, value: NONE };
  const { record } = camera;
  if (!record) return { label, value: "none", state: "idle", title: "No record for this camera" };
  return { label, value: record.created.slice(0, 10), state: "ok",
    title: `${record.count} ${role === "C" ? "views" : "points"}${record.computed ? " · computed" : ""}` };
}

function cameraCard(role: Role, probed: boolean, camera: ProbeCamera | undefined, status: RigStatus | null): Card {
  const found = probed ? !!camera : null, calibration = camera && status?.cameras[role];
  return {
    part: role, name: ROLE[role], found, title: foundTitle(found),
    rows: [
      { label: "Model", value: camera?.model.split(" ").at(-1) ?? NONE, title: camera && `${camera.vendor} ${camera.model}` },
      { label: "Serial", value: camera?.serial ?? NONE },
      recordRow(role, calibration),
      storedRow(role, calibration, status?.seen ?? null),
    ],
  };
}

function controllerCard(status: RigStatus | null): Card {
  const found = status?.controller?.found ?? null, live = status?.controller?.serial, seen = status?.seen ?? null, check = seen?.calibration;
  return {
    part: "controller", name: "Controller", found, title: foundTitle(found),
    rows: [
      live ? { label: "Serial", value: live } : seenRow(seen, "Serial", seen?.serial),
      seenRow(seen, "Firmware", seen?.firmware),
      seenRow(seen, "Store", seen?.revision === undefined ? undefined : `rev ${seen.revision}`),
      seenRow(seen, "Calibration", check?.state, check?.state === "valid" ? "ok" : "warning", check?.reason),
    ],
  };
}

/** `cameras` is null before the probe's first list, `status` until main has one. */
export function rigCards(cameras: readonly ProbeCamera[] | null, status: RigStatus | null): Card[] {
  const { byRole } = rigCameras(cameras ?? []);
  return PARTS.map((part) => (part === "controller" ? controllerCard(status) : cameraCard(part, cameras !== null, byRole[part], status)));
}
