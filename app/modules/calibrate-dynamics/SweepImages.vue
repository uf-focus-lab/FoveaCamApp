<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { payloadToMat, type Session } from "@lib/orchestrator/client";
import UiButton from "@src/ui/UiButton.vue";
import FrameView from "@src/components/FrameView.vue";
import type { calibrateDynamics } from "./contract";
import type { LiveEye } from "./live-plan";

const props = defineProps<{
  session: Session<typeof calibrateDynamics>;
  eyes: readonly LiveEye[];
  scanning: boolean;
  latest: number;
}>();
const block = defineModel<number>({ required: true });
const { telemetry } = props.session;
const blocks = computed(() => telemetry.blocks);
const following = ref(true);
const showing = ref<"trail" | "scan" | "alignment">("trail");
const views = { trail: "Sweep trail", scan: "Single frame", alignment: "Alignment" };
const options = Object.keys(views) as Array<keyof typeof views>;

watch(() => props.latest, index => {
  if (following.value) block.value = index;
}, { immediate: true });

function select(index: number) {
  following.value = index === props.latest;
  block.value = index;
  if (showing.value === "alignment") showing.value = "trail";
}

const images = computed(() => props.eyes.map(eye => {
  const frame = (prefix: string) => {
    const payload = props.session.frame(prefix + eye).payload.value;
    return (payload?.meta?.tCapture ?? 0) >= telemetry.preparedAt ? payloadToMat(payload) : null;
  };
  const sources = {
    trail: frame("trail" + block.value),
    scan: frame("scan" + block.value),
    alignment: frame("alignment"),
  };
  const selected = sources[showing.value] ? showing.value :
    showing.value === "trail" && block.value === props.latest && sources.scan ? "scan" :
    props.scanning && !telemetry.progress ? "alignment" : showing.value;
  return { eye, sources, selected };
}));
</script>

<template>
  <section class="imagery" aria-label="Captured fovea images">
    <div class="navigator">
      <UiButton class="prev" icon="chevron-right" aria-label="Previous sweep" :disabled="!block" @click="select(block - 1)" />
      <select :value="block" aria-label="Recorded sweep" @change="select(Number(($event.target as HTMLSelectElement).value))">
        <option v-for="(b, i) in blocks" :key="i" :value="i" :disabled="i > latest">
          {{ i + 1 }} · {{ b.angleDeg }}° · {{ b.waveform }} · {{ b.frequencyHz }} Hz · ±{{ b.amplitudeV.toFixed(2) }} V
        </option>
      </select>
      <UiButton icon="chevron-right" aria-label="Next sweep" :disabled="block >= latest" @click="select(block + 1)" />
      <UiButton v-if="scanning" :pressed="following" @click="select(latest)">Follow live</UiButton>
    </div>
    <div class="sources" role="group" aria-label="Image source">
      <UiButton v-for="key in options" :key="key" :pressed="showing === key" :disabled="!images.some(i => i.sources[key])"
        @click="showing = key">{{ views[key] }}</UiButton>
    </div>
    <div class="frames" :class="{ single: eyes.length === 1 }">
      <figure v-for="{ eye, sources, selected } in images" :key="eye">
        <figcaption>
          <strong :class="eye">{{ eye === 'L' ? 'Left' : 'Right' }} fovea</strong>
          <span>{{ views[selected] }}</span>
        </figcaption>
        <FrameView class="frame" :mat="sources[selected]" :fullscreen="false" :overlay="false">
          <template #empty><span class="empty">{{ scanning ? 'Waiting for image' : 'Image unavailable' }}</span></template>
        </FrameView>
        <template v-if="eyes.length > 1">
          <figcaption>{{ selected === 'trail' ? 'Single triggered frame' : 'Selected sweep trail' }}</figcaption>
          <FrameView class="frame secondary" :mat="selected === 'trail' ? sources.scan : sources.trail"
            :fullscreen="false" :overlay="false">
            <template #empty><span class="empty">{{ scanning ? 'Waiting for image' : 'Image unavailable' }}</span></template>
          </FrameView>
        </template>
      </figure>
    </div>
    <p>The trail shows each pixel’s brightest value during the selected sweep. The single frame is one exposure from that sweep’s last batch.</p>
  </section>
</template>

<style scoped>
.imagery { display: grid; align-content: start; min-width: 0; gap: 8px; }
.navigator, .sources, figcaption { display: flex; gap: 6px; align-items: center; }
.prev :deep(svg) { transform: rotate(180deg); }
select { min-width: 0; flex: 1; height: var(--ui-control-height); border: 1px solid var(--ui-border);
  background: var(--bg-elevated); border-radius: 4px; padding: 0 7px; font: inherit; color: inherit; }
.frames { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.single { grid-template-columns: 1fr; }
figure { min-width: 0; margin: 0; display: grid; gap: 6px; }
figcaption { justify-content: space-between; color: var(--text-muted); }
.L { color: var(--role-l); }
.R { color: var(--role-r); }
.frame { height: clamp(140px, 28vh, 480px); margin: 0 !important; background: var(--bg-canvas); }
.single .frame { height: clamp(240px, 47vh, 640px); }
.secondary { height: clamp(80px, 18vh, 320px); }
.empty { position: absolute; inset: 0; display: grid; place-content: center; color: var(--text-muted); }
p { margin: 0; color: var(--text-muted); line-height: 1.4; }
</style>
