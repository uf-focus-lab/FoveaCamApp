// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The exposure and gain of a camera as its tile's caption shows them. One read serves every tile of a camera.
// spec: docs/spec/application/camera-controls.md#caption

import { computed, effectScope, onScopeDispose, shallowRef, watch, type ComputedRef, type ShallowRef } from "vue";
import { useSession } from "@lib/orchestrator/client";
import { cameras, type CameraValue, type CameraValueKey, type CameraValues } from "@lib/orchestrator/camera-contract";

export const exposureText = (us: number) => `${(us / 1000).toFixed(2)} ms`;
export const gainText = (db: number) => `${db.toFixed(1)} dB`;
const SHOWN = [["exposure", "Exposure", exposureText], ["gain", "Gain", gainText]] as const satisfies readonly (readonly [CameraValueKey, string, (value: number) => string])[];
const setBy = ({ holder, auto }: CameraValue) => holder ? ` (${holder})` : auto && auto !== "Off" ? " (auto)" : "";

/** The values that the camera has here, and what they say in full. */
export function captionValues(values: CameraValues | null | undefined): { texts: string[]; title: string } {
  const has = SHOWN.flatMap(([key, name, text]) => {
    const now = values?.[key];
    return now ? [{ text: text(now.value), title: `${name} ${text(now.value)}${setBy(now)}` }] : [];
  });
  return { texts: has.map(({ text }) => text), title: has.map(({ title }) => title).join(" · ") };
}

/** What an edit sets on both foveas; null while they are not linked. */
export function linkedTitle(values: CameraValues | null | undefined): string | null {
  const names = SHOWN.flatMap(([key, name]) => values?.[key] ? [name] : []).join(" and ");
  return values?.synced && names ? `${names} linked: an edit of L or R sets both` : null;
}

const READ_MS = 2000;
type Reading = { values: ShallowRef<CameraValues | null>; readers: number; stop(): void };
const readings = new Map<string, Reading>();

function reading(serial: string): Reading {
  const known = readings.get(serial);
  if (known) return known;
  const values = shallowRef<CameraValues | null>(null), scope = effectScope(true);
  scope.run(() => {
    const session = useSession(cameras, "cameras");
    const read = async () => {
      try { values.value = await session.call("cameraValues", { serial }); }
      catch { clearInterval(timer); } // reported by the session client
    };
    const timer = setInterval(read, READ_MS);
    onScopeDispose(() => clearInterval(timer));
    void read();
  });
  const made = { values, readers: 0, stop: () => { scope.stop(); readings.delete(serial); } };
  readings.set(serial, made);
  return made;
}

/** What an edit answered, before the next read. */
export function noteCameraValues(serial: string, values: CameraValues): void {
  const known = readings.get(serial);
  if (known) known.values.value = values;
}

export function useCameraValues(serial: () => string | null | undefined): ComputedRef<CameraValues | null> {
  const mine = shallowRef<Reading | null>(null);
  watch(serial, (now, _, onCleanup) => {
    const held = mine.value = now ? reading(now) : null;
    if (!held) return;
    held.readers++;
    onCleanup(() => { if (--held.readers === 0) held.stop(); });
  }, { immediate: true });
  return computed(() => mine.value?.values.value ?? null);
}
