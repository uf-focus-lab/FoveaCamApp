<!--
  The TeleCanvas choice and what its display reports: one component for the settings and the TeleCanvas window.
  spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas-readout
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import type { ConnectorState } from "@lib/connector/types";
import { dialUrl } from "@lib/connector/dial-url";
import type { Size } from "@lib/telecanvas-peer";
import type { CanvasStatus, TeleCanvasMode, TeleCanvasStatus, TeleCanvasTarget } from "@lib/telecanvas";
import CopyButton from "@src/connector/CopyButton.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import StateGlyph from "../StateGlyph.vue";
import { connectorOff, displayRow, drawingRow, panelRow, targetRow } from "./canvas-readout";

const props = defineProps<{
  target: TeleCanvasTarget;
  host: TeleCanvasStatus;
  canvas: CanvasStatus;
  connector: ConnectorState;
  /** Why the last `target.show` failed. */
  failure: string | null;
  showing: boolean;
}>();
const emit = defineEmits<{ choose: [patch: Partial<TeleCanvasTarget>]; listen: []; panel: [size: Size | null]; showTarget: []; clearTarget: [] }>();

const modes: { value: TeleCanvasMode; label: string }[] = [
  { value: "client", label: "Server" }, { value: "page", label: "Page" }, { value: "host", label: "This app" },
];
const invalid = computed(() => {
  if (!props.target.url) return false;
  try { dialUrl(props.target.url); return false; } catch { return true; }
});
const local = (url: string) => Number(/^(127\.0\.0\.1|localhost)$/.test(new URL(url).hostname));
/** What to open or paste on the display; addresses other machines can reach come first. */
const urls = computed(() => [...props.target.mode === "page" ? props.connector.urls : props.host.urls].sort((a, b) => local(a) - local(b)));
const chosen = ref("");
const url = computed(() => urls.value.includes(chosen.value) ? chosen.value : urls.value[0] ?? "");
const onlyHere = computed(() => props.target.mode === "page" && !!url.value && props.connector.config.scope === "local");

const PANELS = ["1920x1080", "1920x1200", "2560x1440", "2560x1600", "3024x1964", "3440x1440", "3456x2234", "3840x2160", "4096x2160", "4096x2304", "4480x2520", "5120x2880", "6016x3384", "7680x4320"];
const panel = computed(() => props.canvas.panel ? `${props.canvas.panel.w}x${props.canvas.panel.h}` : "");
function choosePanel(text: string) {
  const [w, h] = text.split("x").map(Number);
  emit("panel", w && h ? { w, h } : null);
}

const rows = computed(() => [
  { name: "display", label: "Display", ...displayRow(props) },
  { name: "panel", label: "Panel", ...panelRow(props) },
  { name: "drawing", label: "Canvas", ...drawingRow(props) },
  { name: "target", label: "Target", ...targetRow(props, props.failure) },
]);
const canListen = computed(() => connectorOff(props.connector) && props.target.mode !== "host" && (props.target.mode === "page" || !!props.target.url));
</script>

<template>
  <section class="canvas-readout" aria-label="TeleCanvas">
    <div class="line">
      <span class="label" title="Where the app's projection is shown">TeleCanvas</span>
      <UiSegmented :model-value="target.mode" label="TeleCanvas" :options="modes" @update:model-value="$event && emit('choose', { mode: $event })" />
    </div>

    <div class="line address">
      <template v-if="target.mode === 'client'">
        <span class="label" title="A TeleCanvas server; empty = off">Server</span>
        <input type="text" :value="target.url" :class="{ invalid }" placeholder="http://host:8100/" aria-label="TeleCanvas server" spellcheck="false"
          @change="emit('choose', { url: ($event.target as HTMLInputElement).value })" />
      </template>
      <template v-else>
        <span class="label" :title="target.mode === 'page' ? 'Paste this address into the TeleCanvas page' : 'Open this address on the display'">{{ target.mode === "page" ? "Address for the page" : "Address to open" }}</span>
        <UiNumberField v-if="target.mode === 'host'" class="port" :model-value="target.port" label="Port" :min="1" :max="65535" :step="1" :digits="0"
          @update:model-value="emit('choose', { port: $event })" />
        <StateGlyph v-if="onlyHere" state="warning" title="Only pages on this Mac can connect; the plug in the title bar opens it to the LAN" :size="12" />
        <select v-if="urls.length > 1" class="url" :value="url" title="Address" aria-label="Address" @change="chosen = ($event.target as HTMLSelectElement).value">
          <option v-for="one in urls" :key="one">{{ one }}</option>
        </select>
        <span v-else-if="url" class="url" :title="url">{{ url }}</span>
        <span v-else-if="target.mode === 'host' && host.error" class="url fault" :title="host.error"><StateGlyph state="fault" :size="12" /> {{ host.error }}</span>
        <span v-else class="url off">—</span>
        <CopyButton :text="url" title="Copy" :disabled="!url" />
      </template>
    </div>

    <div v-for="{ name, label, state, code, title, cells } in rows" :key="name" class="line" :class="name">
      <span class="label" :title="name === 'target' ? 'Calibration target' : undefined">{{ label }}</span>
      <StateGlyph :state="name === 'target' && showing ? 'pending' : state" :title="title" />
      <span class="cells">
        <select v-if="name === 'panel'" class="panel-size" :value="panel" title="The panel's own resolution, from its data sheet" aria-label="Panel resolution" :disabled="!canvas.display?.primary"
          @change="choosePanel(($event.target as HTMLSelectElement).value)">
          <option value="">—</option>
          <option v-for="size in PANELS" :key="size" :value="size">{{ size.replace("x", "×") }}</option>
        </select>
        <span v-for="one in cells" :key="one.name" class="cell" :class="[one.name, { none: one.text === '—' }]" :title="one.title">{{ one.text }}</span>
      </span>
      <span class="code" :class="state" :title="title">{{ code }}</span>
      <span class="act">
        <UiButton v-if="name === 'display' && canListen" variant="quiet" icon="play" title="Turn the connector on" aria-label="Turn the connector on" @click="emit('listen')" />
        <template v-if="name === 'target'">
          <UiButton variant="quiet" icon="play" :title="canvas.target ? 'Show it again' : 'Show the calibration target'" aria-label="Show the calibration target"
            :disabled="!canvas.connected" :pending="showing" @click="emit('showTarget')" />
          <UiButton variant="quiet" icon="close" title="Back to the app's canvas" aria-label="Clear the calibration target" :disabled="!canvas.target" @click="emit('clearTarget')" />
        </template>
      </span>
    </div>
  </section>
</template>

<style scoped>
.canvas-readout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; container-type: inline-size; }
.line { display: flex; align-items: center; gap: 8px; block-size: 28px; white-space: nowrap; }
.label { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; color: var(--text-muted); }
.cell, .code, .url { font: 12px/20px var(--ui-mono); font-variant-numeric: tabular-nums; }
.cells { flex: none; display: flex; gap: 8px; inline-size: 340px; }
.cell { text-align: end; }
.cell.none { color: var(--text-faint); }
.viewers { inline-size: 3ch; }
.px { inline-size: 9ch; }
.mm { inline-size: 12ch; }
.density { inline-size: 9ch; }
.method { inline-size: 8ch; }
.revision { inline-size: 3ch; }
.latency { inline-size: 9ch; }
.scale { inline-size: 9ch; }
.code { flex: none; inline-size: 15ch; overflow: hidden; text-overflow: ellipsis; color: var(--text-dim); }
.code.warning { color: var(--warn); }
.code.fault, .url.fault { color: var(--danger-text); }
.act { flex: none; display: flex; justify-content: end; inline-size: 48px; }
.address input {
  box-sizing: border-box; flex: 0 1 42ch; min-inline-size: 20ch; block-size: 24px; padding: 0 6px; border: 1px solid var(--ui-border); border-radius: 3px;
  background: var(--ui-surface); color: inherit; font: 12px/20px var(--ui-mono);
}
.address input:focus-visible { outline: 2px solid var(--ui-focus); }
select:disabled { opacity: .48; }
.address input.invalid { border-color: var(--danger-text); }
.port { flex: none; inline-size: 76px; }
.url { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
span.url { user-select: text; }
.panel-size { margin-inline-start: calc(3ch + 2px); inline-size: 14ch; font: 12px/20px var(--ui-mono); }
select { block-size: 24px; border: 1px solid var(--ui-border); border-radius: 3px; background: var(--ui-surface); color: inherit; }
.off { color: var(--text-faint); }
@container (max-width: 640px) {
  .cells { inline-size: 190px; }
  .line { gap: 5px; }
  .label { font-size: 12px; }
  .density, .method { display: none; }
}
</style>
