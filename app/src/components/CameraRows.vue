<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
  Exposure and gain of one camera. Any rig app shows them for any camera it has open.
  spec: docs/spec/application/camera-controls.md -->
<script setup lang="ts">
import { computed, onScopeDispose, shallowRef } from "vue";
import { useSession } from "@lib/orchestrator/client";
import { cameras, type CameraValueKey, type CameraValues } from "@lib/orchestrator/camera-contract";
import type { AutoMode } from "@lib/camera-config";
import { newestInTurn, useLocalEcho } from "@src/composables/liveInput";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiButton from "@src/ui/UiButton.vue";
import StateGlyph from "./StateGlyph.vue";
import { exposureDetents, fromTrack, toTrack } from "./exposure-scale";

const props = defineProps<{ serial: string }>();
/** Which rows there are is known. */
const emit = defineEmits<{ ready: []; /** The camera or the session has gone. */ gone: [] }>();
const session = useSession(cameras, "cameras");

/** Undefined until the camera has answered. */
const values = shallowRef<CameraValues | null>();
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
  emit("ready");
}
const READ_MS = 1000;
const timer = setInterval(read, READ_MS);
void read();
onScopeDispose(() => clearInterval(timer));

async function set(key: CameraValueKey, edit: { value?: number; auto?: AutoMode }) {
  edits++;
  values.value = await session.call("setCameraValue", { serial: props.serial, key, ...edit });
}

async function sync(on: boolean) {
  edits++;
  values.value = { ...values.value!, synced: on };
  await session.call("setFoveaSync", { on });
}

/** `track`: from the value to the slider and back; `shown`: from the value to its text. */
function row(key: CameraValueKey, label: string, units: string, digits: number, step: number,
  track: { to(value: number): number; from(at: number): number }, perUnit: number, detents?: (range: { min: number; max: number }) => number[]) {
  const live = computed(() => values.value?.[key]);
  const value = useLocalEcho(() => live.value?.value ?? 0, newestInTurn((value: number) => set(key, { value })), { settleMs: READ_MS });
  return computed(() => {
    const now = live.value;
    const manual = !!now && !now.holder && (now.auto ?? "Off") === "Off";
    return {
      key, label, now, step, manual,
      at: track.to(value.value), min: now ? track.to(now.min) : 0, max: now ? track.to(now.max) : 1,
      detents: now ? detents?.(now) : undefined,
      title: now?.holder ? `${now.holder} sets it while it runs` : now && !manual ? "Set by the camera" : undefined,
      entry: {
        readout: now ? `${(value.value / perUnit).toFixed(digits)} ${units}` : "—", value: value.value / perUnit, units,
        commit: (typed: number) => { if (now) value.value = Math.min(Math.max(typed * perUnit, now.min), now.max); },
      },
      slide: (at: number) => { value.value = track.from(at); },
    };
  });
}
const same = (value: number) => value;
const rows = [
  row("exposure", "Exposure", "ms", 2, 0.001, { to: toTrack, from: fromTrack }, 1000, exposureDetents),
  row("gain", "Gain", "dB", 1, 0.1, { to: same, from: same }, 1),
];
</script>

<template>
  <div v-if="rows.some(({ value }) => value.now)" class="camera-values">
    <div class="rows">
      <template v-for="{ value: r } in rows" :key="r.key">
        <div v-if="r.now" class="value-row">
          <RangeSlider :label="r.label" :model-value="r.at" :min="r.min" :max="r.max" :step="r.step" :detents="r.detents" :entry="r.entry"
            :disabled="!r.manual" :aria-label="r.label" :title="r.title" @update:model-value="r.slide" />
          <span class="who">
            <span v-if="r.now.auto" class="modes" :class="{ held: r.now.holder }">
              <UiButton :pressed="r.now.auto === 'Continuous'" :aria-label="`Auto ${r.label.toLowerCase()}`"
                :title="r.now.auto === 'Continuous' ? 'Auto: press to keep this value' : 'Auto: the camera sets it all the time'" :disabled="!!r.now.holder"
                @click="set(r.key, { auto: r.now.auto === 'Continuous' ? 'Off' : 'Continuous' })">Auto</UiButton>
              <UiButton icon="crosshair" :pressed="r.now.auto === 'Once'" :aria-label="`Auto ${r.label.toLowerCase()} once`" :disabled="!!r.now.holder"
                title="Auto once: the camera sets it now, then leaves it" @click="set(r.key, { auto: 'Once' })" />
            </span>
            <StateGlyph v-if="r.now.holder" state="idle" icon="lock" :title="r.title" />
          </span>
        </div>
      </template>
    </div>
    <UiButton v-if="values && values.synced !== null" :pressed="values.synced" :icon="values.synced ? 'link' : 'unlink'"
      aria-label="Sync the fovea cameras" :title="values.synced ? 'Synced: an edit sets both fovea cameras' : 'Not synced: an edit sets this camera only'"
      @click="sync(!values.synced)" />
  </div>
</template>

<style scoped>
.camera-values, .value-row { display: flex; align-items: center; gap: var(--sp-4); }
.rows { flex: 1; min-inline-size: 0; display: grid; gap: var(--sp-2); }
.who { flex: none; display: grid; align-items: center; justify-items: end; }
.who > * { grid-area: 1 / 1; }
.modes { display: flex; gap: var(--sp-2); }
.held { visibility: hidden; }
</style>
