// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import type { TrackingKernel } from "core/Tracker";
import type { VisitScan } from "./scan";
import { deepEqual } from "@lib/store-patch";
import { MAX_MULTI_FOVEA_TARGETS } from "../contract";
import { scheduledProfile, validateScanProfile } from "./schedule";
import type { Point2d, Rect } from "core/Geometry";

export type FoveaGain = { gainDb: number; autoGain?: boolean };
export type TargetCameras = { linked: boolean; L: FoveaGain; R: FoveaGain };
export type VergenceSettings = { response: number; minScore: number; maxStepMrad: number };
export const DEFAULT_VERGENCE: VergenceSettings = { response: 0.5, minScore: 0.7, maxStepMrad: 3 };

// Wide angles and aim offsets are radians. The tracker ROI is in undistorted pixels.
export type TargetDefinition = {
  id: string;
  label: string;
  enabled: boolean;
  eyes: "L" | "R" | "stereo";
  autoEye?: boolean;
  autoSelected?: boolean;
  frequencyOverride?: boolean;
  amplitudeOverride?: boolean;
  distanceMm: number | null;
  autoVergence?: boolean;
  vergence?: VergenceSettings;
  camera?: TargetCameras;
  location:
    | { kind: "fixed"; angle: Point2d }
    | { kind: "track"; kernel?: TrackingKernel; roi: Rect; aimOffset: Point2d; maxAgeUs: number; maxSpeedRadS: number };
  program:
    | { kind: "object"; exposureUs: number; rightExposureUs?: number }
    | { kind: "ring" | "strip"; profile: VisitScan;
        autoAxis?: boolean; autoTiming?: boolean; ringMarginUs?: number };
};

export type Target = Readonly<TargetDefinition & {
  revision: number;
  enabledSince: number;
  generation: number;
}>;

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

function validateScan(profile: VisitScan, ring: boolean) {
  const { scan_mode: mode, scan_amp: amplitude, scan_ratio: ratio } = profile;
  if (ring ? mode !== "ellipse" : mode !== "linear") {
    throw new Error(ring ? "1D BlinkCode requires an ellipse" : "2D BlinkCode requires a linear pass");
  }
  if (!Number.isFinite(profile.scan_axis_deg) || !(amplitude > 0 && amplitude <= 180)) {
    throw new Error("Invalid scan direction or amplitude");
  }
  if (ring && !(ratio > 0 && ratio <= 1)) throw new Error("Invalid ring ratio");
  validateScanProfile(profile);
}

function validate({ program, location, distanceMm, vergence, camera }: TargetDefinition) {
  if (vergence && !(vergence.response >= 0.05 && vergence.response <= 1 &&
      vergence.minScore >= 0.5 && vergence.minScore <= 1 &&
      vergence.maxStepMrad >= 0.1 && vergence.maxStepMrad <= 3))
    throw new Error("Invalid auto vergence settings");
  if (camera && (typeof camera.linked !== "boolean" || [camera.L, camera.R].some(setting =>
    !Number.isFinite(setting?.gainDb) || (setting.autoGain !== undefined && typeof setting.autoGain !== "boolean"))))
    throw new Error("Invalid fovea gain settings");
  if (distanceMm !== null && !(Number.isFinite(distanceMm) && distanceMm > 0))
    throw new Error("Expected a positive target distance or infinity");
  if (program.kind === "object") {
    if ([program.exposureUs, program.rightExposureUs ?? program.exposureUs].some(us => !Number.isSafeInteger(us) || us <= 0))
      throw new Error("Expected a positive exposure in microseconds");
  } else validateScan(scheduledProfile(program), program.kind === "ring");
  const angle = location.kind === "fixed" ? location.angle : location.aimOffset;
  if (!Number.isFinite(angle.x) || !Number.isFinite(angle.y)) throw new Error("Invalid target angle");
  if (location.kind === "track") {
    const { roi, maxAgeUs, maxSpeedRadS, kernel } = location;
    if (kernel !== undefined && kernel !== "auto" && kernel !== "strip" && kernel !== "kcf")
      throw new Error("Unknown tracking kernel");
    if (![roi.x, roi.y, roi.width, roi.height, maxSpeedRadS].every(Number.isFinite) ||
        roi.width <= 0 || roi.height <= 0 || !Number.isSafeInteger(maxAgeUs) ||
        maxAgeUs <= 0 || maxSpeedRadS <= 0) throw new Error("Invalid tracking ROI or limits");
  }
}

function sameSeed(a: TargetDefinition["location"], b: TargetDefinition["location"]): boolean {
  if (a.kind !== "track" || b.kind !== "track") return a.kind === b.kind;
  return (a.kernel ?? "auto") === (b.kernel ?? "auto") && a.roi.x === b.roi.x && a.roi.y === b.roi.y &&
    a.roi.width === b.roi.width && a.roi.height === b.roi.height;
}

function revisionOf(definition: TargetDefinition, previous?: Target, reseed = false): Target {
  validate(definition);
  const revision = (previous?.revision ?? 0) + 1;
  const enabledSince = definition.enabled && previous?.enabled ? previous.enabledSince : revision;
  const keepSeed = !reseed && previous && previous.enabled === definition.enabled &&
    sameSeed(previous.location, definition.location);
  const generation = keepSeed ? previous.generation : revision;
  return freeze({ ...structuredClone(definition), revision, enabledSince, generation });
}

function tracked(target: TargetDefinition) {
  return target.enabled && target.location.kind === "track";
}

export type PassEntry = Readonly<{ id: string; enabledSince: number }>;

export class TargetRoster {
  private targets = new Map<string, Target>();
  private used = new Set<string>();
  private version = 0;

  get revision() { return this.version; }

  get(id: string) { return this.targets.get(id); }

  list(): readonly Target[] { return [...this.targets.values()]; }

  sync(definitions: readonly TargetDefinition[]) {
    const before = this.list();
    const next = new Map<string, Target>();
    let active = 0;
    let changed = before.length !== definitions.length;
    for (const [i, definition] of definitions.entries()) {
      const { id } = definition;
      const previous = this.targets.get(id);
      if (!id || next.has(id) || !previous && this.used.has(id)) throw new Error("Target ID already used");
      if (tracked(definition) && ++active > MAX_MULTI_FOVEA_TARGETS) throw new Error("No free wide tracking slot");
      const target = previous && deepEqual(previous, { ...definition, revision: previous.revision,
        enabledSince: previous.enabledSince, generation: previous.generation })
        ? previous : revisionOf(definition, previous);
      next.set(id, target);
      if (before[i] !== target) changed = true;
    }
    if (!changed) return;
    this.targets = next;
    for (const id of next.keys()) this.used.add(id);
    this.version++;
  }

  add(definition: TargetDefinition, expected = this.version): Target {
    if (expected !== this.version) throw new Error("Stale roster revision");
    if (!definition.id || this.used.has(definition.id)) throw new Error("Target ID already used");
    const added = this.save(definition);
    this.used.add(added.id);
    return added;
  }

  update(id: string, revision: number, patch: Partial<Omit<TargetDefinition, "id">>): Target {
    const previous = this.current(id, revision);
    return this.save({ ...previous, ...patch, id }, previous);
  }

  reseed(id: string, revision: number, roi: Rect): Target {
    const previous = this.current(id, revision);
    if (previous.location.kind !== "track") throw new Error("A fixed target has no tracking ROI");
    return this.save({ ...previous, location: { ...previous.location, roi } }, previous, true);
  }

  remove(id: string, revision: number) {
    this.current(id, revision);
    this.targets.delete(id);
    this.version++;
  }

  reorder(ids: readonly string[], expected = this.version) {
    if (expected !== this.version) throw new Error("Stale roster revision");
    if (ids.length !== this.targets.size || new Set(ids).size !== ids.length ||
        ids.some(id => !this.targets.has(id))) throw new Error("Expected every target once");
    this.targets = new Map(ids.map(id => [id, this.targets.get(id)!]));
    this.version++;
  }

  openPass(): readonly PassEntry[] {
    return freeze([...this.targets.values()]
      .filter(target => target.enabled)
      .map(({ id, enabledSince }) => ({ id, enabledSince })));
  }

  resolve(entry: PassEntry): Target | undefined {
    const target = this.targets.get(entry.id);
    return target?.enabled && target.enabledSince === entry.enabledSince ? target : undefined;
  }

  private current(id: string, revision: number) {
    const current = this.targets.get(id);
    if (!current || revision !== current.revision) throw new Error("Stale target revision");
    return current;
  }

  private save(definition: TargetDefinition, previous?: Target, reseed = false): Target {
    if (tracked(definition) && !(previous && tracked(previous)) &&
        this.list().filter(tracked).length >= MAX_MULTI_FOVEA_TARGETS) {
      throw new Error("No free wide tracking slot");
    }
    const target = revisionOf(definition, previous, reseed);
    this.targets.set(target.id, target);
    this.version++;
    return target;
  }
}
