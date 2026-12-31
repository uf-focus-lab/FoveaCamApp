<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
  Exposure and gain of one camera. Any rig app shows them for any camera it has open.
  spec: docs/spec/application/camera-controls.md -->
<script setup lang="ts">
import { computed, onScopeDispose, shallowRef } from "vue";
import { useSession } from "@lib/orchestrator/client";
import { cameras, type CameraValue, type CameraValueKey, type CameraValues } from "@lib/orchestrator/camera-contract";
import type { AutoMode } from "@lib/camera-config";
import { errorLine } from "@lib/util/errors";
import { newestInTurn, useLocalEcho } from "@src/composables/liveInput";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiLinkToggle from "@src/ui/UiLinkToggle.vue";
import StateGlyph from "./StateGlyph.vue";
import { exposureDetents, fromTrack, toTrack } from "./exposure-scale";
import { noteCameraValues } from "./camera-values";
import { differs } from "./tile-menu";

const props = defineProps<{ serial: string }>();
/** `ready`: which rows there are is known, and the pixel format. */
const emit = defineEmits<{ ready: [format: string | null]; /** The camera or the session has gone. */ gone: [] }>();
const session = useSession(cameras, "cameras");

/** Undefined until the camera has answered. */
const values = shallowRef<CameraValues | null>();
/** Why the last edit of a value failed. */
const refusals = shallowRef<Partial<Record<CameraValueKey, string>>>({});
let edits = 0;
async function read() {
  const before = edits, had = !!values.value;
  try {
    const now = await session.call("cameraValues", { serial: props.serial });
    if (had && !now) emit("gone");
    if (before === edits) values.value = now; // else older than what an edit answered
  } catch {
    clearInterval(timer); // reported by the session client
    if (had) emit("gone");
  }
  emit("ready", values.value?.format ?? null);
}
const READ_MS = 1000;
const timer = setInterval(read, READ_MS);
void read();
onScopeDispose(() => clearInterval(timer));

async function set(key: CameraValueKey, edit: { value?: number; auto?: AutoMode }) {
  edits++;
  try {
    noteCameraValues(props.serial, values.value = await session.call("setCameraValue", { serial: props.serial, key, ...edit }));
    refusals.value = { ...refusals.value, [key]: undefined };
  } catch (error) {
    refusals.value = { ...refusals.value, [key]: errorLine(error) };
    await read(); // reported by the session client; shows what the cameras have
  }
}

async function sync(on: boolean) {
  edits++;
  values.value = { ...values.value!, synced: on };
  try { await session.call("setFoveaSync", { on }); } catch { /* reported by the session client */ }
  await read();
}

/** `track`: from the value to the slider and back; `shown`: from the value to its text. */
function row(key: CameraValueKey, label: string, units: string, digits: number, step: number,
  track: { to(value: number): number; from(at: number): number }, perUnit: number, detents?: (range: { min: number; max: number }) => number[]) {
  const live = computed(() => values.value?.[key]);
  const value = useLocalEcho(() => live.value?.value ?? 0, newestInTurn((value: number) => set(key, { value })), { settleMs: READ_MS });
  return computed(() => {
    const now = live.value;
    const manual = !!now && !now.holder && (now.auto ?? "Off") === "Off";
    const text = (value: number) => `${(value / perUnit).toFixed(digits)} ${units}`, other = now?.other;
    return {
      key, label, now, step, manual,
      difference: now && other && (differs(key, now) || refusals.value[key]) ? `${other.role === "L" ? "Left" : "Right"}: ${text(other.value)}${
        (other.auto ?? "Off") === "Off" ? "" : ` (${other.auto === "Once" ? "auto once" : "auto"})`}${refusals.value[key] ? `\n${refusals.value[key]}` : ""}\nThe next edit sets both` : null,
      at: track.to(value.value), min: now ? track.to(now.min) : 0, max: now ? track.to(now.max) : 1,
      detents: now ? detents?.(now) : undefined,
      title: now?.holder ? `${now.holder} sets it while it runs` : now && !manual ? "Set by the camera" : undefined,
      entry: {
        readout: now ? text(value.value) : "—", value: value.value / perUnit, units,
        commit: (typed: number) => { if (now) value.value = Math.min(Math.max(typed * perUnit, now.min), now.max); },
      },
      slide: (at: number) => { value.value = track.from(at); },
    };
  });
}
const autoBlocked = ({ timedBy }: CameraValue) => timedBy ? `Not now: ${timedBy} needs a set exposure` : undefined;
const same = (value: number) => value;
const rows = [
  row("exposure", "Exposure", "ms", 2, 0.001, { to: toTrack, from: fromTrack }, 1000, exposureDetents),
  row("gain", "Gain", "dB", 1, 0.1, { to: same, from: same }, 1),
];
const shown = computed(() => rows.map(({ value }) => value).filter(({ now }) => now));
const differing = computed(() => shown.value.filter(({ difference }) => difference));
const timed = computed(() => shown.value.find(({ now }) => now!.timedBy));
/** What the link button decides; a value that something is timed by is always one for both. */
const governed = computed(() => shown.value.filter(({ now }) => !now!.timedBy).map(({ label }) => label.toLowerCase()).join(" and "));
</script>

<template>
  <div v-if="values && values.synced !== null && shown.length" class="pair">
    <UiLinkToggle :model-value="values.synced" label="L + R" name="Sync the fovea cameras"
      :title="`An edit of ${governed} sets ${values.synced ? 'both fovea cameras' : 'this camera only'}`" @update:model-value="sync" />
    <UiLinkToggle v-if="timed && !values.synced" :model-value="true" disabled :label="timed.label" :name="`${timed.label} is one for both`"
      :title="`${timed.now!.timedBy} needs one ${timed.label.toLowerCase()} for both foveas: an edit sets both`" />
    <span v-for="r in differing" :key="r.key" class="difference" :title="r.difference!"><StateGlyph state="warning" :title="r.difference!" />{{ r.label }}</span>
  </div>
  <div v-for="r in shown" :key="r.key" class="value-row">
    <RangeSlider :label="r.label" :model-value="r.at" :min="r.min" :max="r.max" :step="r.step" :detents="r.detents" :entry="r.entry"
      :disabled="!r.manual" :aria-label="r.label" :title="r.title" @update:model-value="r.slide" />
    <span class="who">
      <span v-if="r.now!.auto" class="modes" :class="{ hidden: r.now!.holder }">
        <UiButton :pressed="r.now!.auto === 'Continuous'" :aria-label="`Auto ${r.label.toLowerCase()}`"
          :title="r.now!.auto === 'Continuous' ? 'Auto: press to keep this value' : autoBlocked(r.now!) ?? 'Auto: the camera sets it all the time'"
          :disabled="!!r.now!.holder || !!r.now!.timedBy && r.now!.auto === 'Off'"
          @click="set(r.key, { auto: r.now!.auto === 'Continuous' ? 'Off' : 'Continuous' })">Auto</UiButton>
        <UiButton :pressed="r.now!.auto === 'Once'" :aria-label="`Auto ${r.label.toLowerCase()} once`" :disabled="!!r.now!.holder || !!r.now!.timedBy"
          :title="autoBlocked(r.now!) ?? 'Auto once: the camera sets it now, then leaves it'" @click="set(r.key, { auto: 'Once' })">1×</UiButton>
      </span>
      <StateGlyph v-if="r.now!.holder" state="idle" icon="lock" :title="r.title" />
    </span>
  </div>
</template>

<style scoped>
.pair, .difference { display: flex; align-items: center; }
.pair { gap: var(--sp-8); }
.difference { gap: var(--sp-4); color: var(--warn); }
.value-row { display: flex; align-items: center; gap: var(--sp-4); }
.who { flex: none; display: grid; align-items: center; justify-items: start; }
.who > * { grid-area: 1 / 1; }
.modes { display: flex; gap: var(--sp-2); }
.hidden { visibility: hidden; }
</style>
