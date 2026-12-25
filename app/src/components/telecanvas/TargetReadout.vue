<!--
  Where to open the calibration target, and what the display that shows it reports.
  spec: docs/spec/orchestration/orchestrator-runtime.md#target-page
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import type { ConnectorState } from "@lib/connector/types";
import type { TargetDescription } from "@lib/target-display";
import CopyButton from "@src/connector/CopyButton.vue";
import UiButton from "@src/ui/UiButton.vue";
import StateGlyph from "../StateGlyph.vue";
import { targetPeer, targetReadout, targetUrls } from "./target-readout";

const props = defineProps<{ connector: ConnectorState; target: TargetDescription | null; failure: string | null }>();
const emit = defineEmits<{ listen: [] }>();

const urls = computed(() => targetUrls(props.connector));
const chosen = ref("");
const url = computed(() => urls.value.includes(chosen.value) ? chosen.value : urls.value[0] ?? "");
const readout = computed(() => targetReadout({ connected: !!targetPeer(props.connector), target: props.target, failure: props.failure }));
</script>

<template>
  <section class="target" aria-label="Calibration target">
    <div class="address">
      <span class="label" title="Open the address on the display, in a browser, full screen">Calibration target</span>
      <select v-if="urls.length > 1" class="url" :value="url" title="Address" aria-label="Address" @change="chosen = ($event.target as HTMLSelectElement).value">
        <option v-for="address in urls" :key="address">{{ address }}</option>
      </select>
      <span v-else-if="url" class="url" :title="connector.config.scope === 'local' ? 'Only this Mac; the plug in the title bar opens it to the LAN' : url">{{ url }}</span>
      <span v-else class="url off" :title="connector.error ?? undefined"><StateGlyph v-if="connector.error" state="fault" :title="connector.error" :size="12" /> connector off</span>
      <CopyButton v-if="url" :text="url" title="Copy" />
      <UiButton v-else variant="quiet" icon="play" title="Turn the connector on" aria-label="Turn the connector on" @click="emit('listen')" />
    </div>
    <div class="display">
      <StateGlyph :state="readout.state" :title="readout.title" />
      <span v-for="{ name, text, title } in readout.cells" :key="name" :class="name" :title="title">{{ text }}</span>
      <span class="code" :class="readout.state" :title="readout.title">{{ readout.code }}</span>
    </div>
  </section>
</template>

<style scoped>
.target { display: grid; gap: 4px; padding-block-start: 12px; border-block-start: 1px solid var(--border); }
.address { display: flex; align-items: center; gap: 8px; block-size: 28px; }
.label { flex: 1; color: var(--text-muted); }
.url { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 12px/20px var(--ui-mono); }
span.url { user-select: text; }
select.url { block-size: 24px; border: 1px solid var(--ui-border); border-radius: 3px; background: var(--ui-surface); color: inherit; }
.off { color: var(--text-faint); }
.display { display: grid; grid-template-columns: 14px 9ch 5ch 10ch 3ch 4ch minmax(0, 1fr); gap: 1.5ch; align-items: center; font: 12px/20px var(--ui-mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ratio, .pitch, .revision, .level { text-align: end; }
.ratio, .level { color: var(--text-dim); }
.code { overflow: hidden; text-overflow: ellipsis; }
.code.warning { color: var(--warn); }
.code.fault { color: var(--danger-text); }
</style>
