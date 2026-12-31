// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the rig lacks, and the parts each app cannot work without.
// spec: docs/spec/application/windows.md#welcome

import { ROLE, type Role } from "./camera-config.js";
import type { Card, PartId } from "./rig-cards.js";
import type { AppId } from "./windows.js";

const CAMERAS = ["L", "C", "R"] as const satisfies readonly Role[];
const WHOLE: readonly PartId[] = [...CAMERAS, "controller"];
/** `camera`: any one. */
const NEEDS: Record<AppId, readonly PartId[] | "camera"> = {
  "disparity-scope": WHOLE,
  "multi-fovea": WHOLE,
  "manual-control": WHOLE,
  "mirror-link": WHOLE,
  "single-capture": "camera",
  playground: [],
  "calibrate-intrinsic": "camera",
  "calibrate-extrinsic": WHOLE,
  "calibrate-distortion": WHOLE,
  "calibrate-drift": WHOLE,
  "calibrate-rig": WHOLE,
  "calibrate-dynamics": WHOLE,
  "manage-cameras": "camera",
};

const nameOf = (part: PartId) => (part === "controller" ? "Controller" : ROLE[part]);
const notFound = (parts: readonly PartId[]) => `Not found: ${parts.map(nameOf).join(", ")}`;

/** The parts looked for and not found; one that is not known is not missing. */
export const missingParts = (cards: readonly Pick<Card, "part" | "found">[]): PartId[] =>
  WHOLE.filter((part) => cards.some((card) => card.part === part && card.found === false));

/** Why an app cannot work with the rig as it stands; null when it can. */
export function lacking(app: AppId, missing: readonly PartId[], cameras: number | null): string | null {
  const needs = NEEDS[app];
  if (needs === "camera") return cameras === 0 ? "No camera found" : null;
  const parts = needs.filter((part) => missing.includes(part));
  return parts.length ? notFound(parts) : null;
}

export type Gap = { found: string; cameras: Role[]; controller: boolean; title: string };
/** The status row's short form: the cameras of a role found of three, then what is missing. */
export function gapOf(missing: readonly PartId[]): Gap | null {
  if (!missing.length) return null;
  const cameras = CAMERAS.filter((role) => missing.includes(role));
  return { found: `${CAMERAS.length - cameras.length}/${CAMERAS.length}`, cameras, controller: missing.includes("controller"), title: notFound(missing) };
}
