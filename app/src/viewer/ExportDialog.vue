<script setup lang="ts">
// Per-stream VIDEO-EXPORT dialog. A proper modal
// consistent with the viewer's existing modal pattern; every option reads the
// pure codec table (`export/codecs`) so the UI can never offer a combination the
// ffmpeg-arg builder can't produce. Disabled controls always carry a WHY hint
// (design tokens, instant/snap/layout-stable).
import { computed, ref, watch } from "vue";
import {
  CODECS,
  pixfmtsFor,
  defaultPixfmtFor,
  alphaSupported,
  containerFor,
  defaultExportBasename,
  codec as codecSpec,
  type CodecId,
} from "./export/codecs";
import UiButton from "../ui/UiButton.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiRow from "../ui/UiRow.vue";
import UiSelect from "../ui/UiSelect.vue";
import UiTextField from "../ui/UiTextField.vue";
import UiToggle from "../ui/UiToggle.vue";
import "../ui/native-controls.css";
import type { ExportRequest, NormalizeMode } from "./export/types";

const props = defineProps<{
  /** Frame channel topic being exported. */
  channel: string;
  /** Recording basename (no extension) for the default filename. */
  recording: string;
  /** Source frame width/height (px) — shown + carried for validation. */
  width: number;
  height: number;
  /** Detected default fps (median-ish; overridable). */
  defaultFps: number;
  /** ffmpeg resolved by the engine — else the whole dialog shows the hint. */
  ffmpegAvailable: boolean;
  /** Undistort offerable: calibration present AND this is the wide/center
   *  stream. When false the toggle is disabled with `undistortReason`. */
  undistortAvailable: boolean;
  /** Why undistort is unavailable (shown when disabled). */
  undistortReason: string;
  /** Global parallel-export policy (persisted). */
  parallel: boolean;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "submit", request: ExportRequest): void;
  (e: "set-parallel", value: boolean): void;
}>();

const choices = <Id extends string>(list: readonly { id: Id; label: string }[]) => list.map(({ id, label }) => ({ value: id, label }));

const codec = ref<CodecId>("x264");
const profile = ref<string>("422");
const pixfmt = ref<string>("yuv420p");
const fpsText = ref(String(Math.max(1, Math.round(props.defaultFps) || 30)));
const fps = computed(() => Number.parseFloat(fpsText.value));
const normalize = ref<NormalizeMode>("as-is");
const undistort = ref<boolean>(props.undistortAvailable); // DEFAULT applied
const alpha = ref<boolean>(true); // DEFAULT enabled (gated below)
const busy = ref(false);

const spec = computed(() => codecSpec(codec.value));
const isProRes = computed(() => codec.value === "prores");
const pixfmtOptions = computed(() => pixfmtsFor(codec.value, profile.value));

// Codec change → reset profile + pixfmt to that codec's defaults (layout-stable,
// instant). ProRes profile change → reset pixfmt (422/HQ vs 4444 alpha).
watch(codec, (c) => {
  const s = codecSpec(c);
  profile.value = s.defaultProfile ?? "422";
  pixfmt.value = defaultPixfmtFor(c, profile.value);
});
watch(profile, (p) => {
  if (isProRes.value) pixfmt.value = defaultPixfmtFor("prores", p);
});

// Alpha is only meaningful when the pixfmt supports it AND undistort is on (OOB
// remap regions are what alpha reveals). Otherwise it's forced off with
// a reason.
const pixfmtHasAlpha = computed(() => alphaSupported(codec.value, pixfmt.value));
const alphaEnabled = computed(() => pixfmtHasAlpha.value && undistort.value);
const alphaReason = computed(() => {
  if (!pixfmtHasAlpha.value) return "The selected format/pixel format has no alpha channel";
  if (!undistort.value) return "Transparency only reveals undistort out-of-bounds regions — enable Undistort";
  return "";
});
// Keep the alpha checkbox visually consistent when it can't apply.
const effectiveAlpha = computed(() => alphaEnabled.value && alpha.value);

const container = computed(() => containerFor(codec.value));
const outName = computed(
  () => `${defaultExportBasename(props.recording, props.channel)}.${container.value}`,
);

const fpsValid = computed(() => Number.isFinite(fps.value) && fps.value > 0);

async function confirm(): Promise<void> {
  if (!props.ffmpegAvailable || !fpsValid.value || busy.value) return;
  busy.value = true;
  try {
    const path = await window.foveaBridge?.showExportSaveDialog?.(
      defaultExportBasename(props.recording, props.channel),
      container.value,
    );
    if (!path) return; // cancelled
    const request: ExportRequest = {
      channel: props.channel,
      codec: codec.value,
      pixfmt: pixfmt.value,
      ...(isProRes.value ? { profile: profile.value } : {}),
      fps: fps.value,
      normalize: normalize.value,
      undistort: undistort.value && props.undistortAvailable,
      alpha: effectiveAlpha.value,
      outputPath: path,
    };
    emit("submit", request);
    emit("close");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="ui-controls native-controls">
    <UiDialog title="Export video" open @update:open="$event || emit('close')">
      <div v-if="!ffmpegAvailable" class="missing">ffmpeg not found · <code>brew install ffmpeg</code>, then reopen this recording</div>
      <div v-else class="fields">
        <UiRow label="Stream"><template #value>{{ channel }} · {{ width }}×{{ height }}</template></UiRow>
        <UiRow label="Format"><UiSelect class="wide" v-model="codec" label="Format" :options="choices(CODECS)" /></UiRow>
        <UiRow v-if="isProRes" label="Profile"><UiSelect class="wide" v-model="profile" label="Profile" :options="choices(spec.profiles ?? [])" /></UiRow>
        <UiRow label="Pixel format"><UiSelect class="wide" v-model="pixfmt" label="Pixel format" :options="choices(pixfmtOptions)" /></UiRow>
        <UiRow label="Frame rate">
          <!-- Without a detected rate there is nothing to go back to. -->
          <UiButton variant="quiet" icon="reset" :title="`Reset to detected · ${Math.round(defaultFps) || '—'} fps`" aria-label="Reset to the detected rate" :disabled="!Math.round(defaultFps)"
            @click="fpsText = String(Math.max(1, Math.round(defaultFps)))" />
          <UiTextField v-model="fpsText" live class="fps" type="number" min="1" step="1" label="Frame rate" :invalid="!fpsValid" /><span>fps</span>
        </UiRow>
        <UiRow label="Timing">
          <UiSelect class="wide" v-model="normalize" label="Timing" :options="[{ value: 'as-is', label: 'As-is (aligned frames)' }, { value: 'resample', label: 'More accurate (resample + blend)' }]" />
        </UiRow>
        <UiRow label="Undistort" :title="undistortAvailable ? 'Correct lens distortion' : undistortReason">
          <UiToggle v-model="undistort" label="Undistort" :title="undistortAvailable ? 'Correct lens distortion' : undistortReason" :disabled="!undistortAvailable" />
        </UiRow>
        <!-- Off while alpha is unavailable; the choice comes back with it. -->
        <UiRow label="Transparency" :title="alphaEnabled ? 'Out-of-bounds regions transparent' : alphaReason">
          <UiToggle :model-value="effectiveAlpha" label="Transparency" :title="alphaEnabled ? 'Out-of-bounds regions transparent' : alphaReason" :disabled="!alphaEnabled" @update:model-value="alpha = $event" />
        </UiRow>
        <UiRow label="Parallel exports" title="Several exports at once · applies to all">
          <UiToggle :model-value="parallel" label="Parallel exports" title="Several exports at once · applies to all" @update:model-value="emit('set-parallel', $event)" />
        </UiRow>
        <UiRow label="Output"><template #value>{{ outName }}</template></UiRow>
      </div>
      <template #actions>
        <UiButton @click="emit('close')">Cancel</UiButton>
        <UiButton variant="primary" :disabled="!ffmpegAvailable || !fpsValid" :pending="busy" @click="confirm">Export…</UiButton>
      </template>
    </UiDialog>
  </div>
</template>

<style scoped>
.fields { --w-label: var(--w-label-wide); display: flex; flex-direction: column; gap: var(--sp-2); inline-size: calc(var(--w-slider) + var(--w-slider-min) + var(--sp-12)); }
div.fields .wide { inline-size: 100%; }
div.fields .fps { flex: none; inline-size: var(--w-number); }
.missing { color: var(--text-strong); }
code { color: var(--text); user-select: text; }
</style>
