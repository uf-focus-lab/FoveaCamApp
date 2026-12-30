<!--
  The TeleCanvas choice and what its display reports: one component for the settings and the TeleCanvas window.
  spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas-readout
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import type { ConnectorState } from "@lib/connector/types";
import { displayKey, primaryViewer, type Size } from "@lib/telecanvas-peer";
import { teleCanvasDialUrl, type CanvasStatus, type TeleCanvasMode, type TeleCanvasStatus, type TeleCanvasTarget } from "@lib/telecanvas";
import CopyButton from "@src/connector/CopyButton.vue";
import PlugIcon from "@src/connector/PlugIcon.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSelect from "@src/ui/UiSelect.vue";
import UiTextField from "@src/ui/UiTextField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import StateGlyph from "../StateGlyph.vue";
import { displayRow, drawingRow, listenCode, panelRow, targetHindrance, targetRow } from "./canvas-readout";

const props = defineProps<{
  target: TeleCanvasTarget;
  host: TeleCanvasStatus;
  canvas: CanvasStatus;
  connector: ConnectorState;
  showing: boolean;
  /** Only what the display reports, without the choice of the server. */
  compact?: boolean;
  /** A run draws on the display: nothing here may change it. */
  locked?: boolean;
}>();
const emit = defineEmits<{ choose: [patch: Partial<TeleCanvasTarget>]; connector: []; panel: [size: Size | null]; showTarget: []; clearTarget: [] }>();

const modes: { value: TeleCanvasMode; label: string }[] = [
  { value: "client", label: "Server" }, { value: "page", label: "Page" }, { value: "host", label: "This app" },
];
const invalid = computed(() => props.target.mode === "client" && !!props.target.url && !teleCanvasDialUrl(props.target));
const local = (url: string) => Number(/^(127\.0\.0\.1|localhost)$/.test(new URL(url).hostname));
/** What to open or paste on the display; addresses other machines can reach come first. */
const urls = computed(() => [...props.target.mode === "page" ? props.connector.urls : props.host.urls].sort((a, b) => local(a) - local(b)));
const chosen = ref("");
const url = computed(() => urls.value.includes(chosen.value) ? chosen.value : urls.value[0] ?? "");
const onlyHere = computed(() => props.target.mode === "page" && !!url.value && props.connector.config.scope === "local");

const viewer = computed(() => props.canvas.display && primaryViewer(props.canvas.display));
const PANELS = ["1920x1080", "1920x1200", "2560x1440", "2560x1600", "3024x1964", "3440x1440", "3456x2234", "3840x2160", "4096x2160", "4096x2304", "4480x2520", "5120x2880", "6016x3384", "7680x4320"];
const panel = computed(() => props.canvas.panel ? `${props.canvas.panel.w}x${props.canvas.panel.h}` : "");
/** Unlisted sizes come first: the one that was set, and the page's own. */
const panels = computed(() => {
  const own = viewer.value ? `${viewer.value.px.w}x${viewer.value.px.h}` : "";
  return [...new Set([panel.value, own])].filter(size => size && !PANELS.includes(size)).concat(PANELS);
});
function choosePanel(text: string) {
  const [w, h] = text.split("x").map(Number);
  emit("panel", w && h ? { w, h } : null);
}

const rows = computed(() => [
  { name: "display", label: "Display", ...displayRow(props) },
  { name: "panel", label: "Panel", ...panelRow(props) },
  { name: "drawing", label: "Canvas", ...drawingRow(props) },
  { name: "target", label: "Target", ...targetRow(props) },
]);
const hindrance = computed(() => targetHindrance(props));
const canListen = computed(() => !props.connector.config.enabled && (props.target.mode === "page" || props.target.mode === "client" && !!teleCanvasDialUrl(props.target)));
</script>

<template>
  <section class="canvas-readout" :class="{ compact }" aria-label="TeleCanvas">
    <div v-if="!compact" class="line">
      <span class="label" title="Where the app's projection is shown">TeleCanvas</span>
      <UiSegmented :model-value="target.mode" label="TeleCanvas" :options="modes" @update:model-value="$event && emit('choose', { mode: $event })" />
    </div>

    <div v-if="!compact" class="line address">
      <template v-if="target.mode === 'client'">
        <span class="label" title="A TeleCanvas server; empty = off">Server</span>
        <UiTextField class="server" :model-value="target.url" :invalid="invalid" placeholder="http://host:8100/" label="TeleCanvas server" @update:model-value="emit('choose', { url: $event })" />
        <StateGlyph v-if="invalid" class="bad" state="fault" title="Not an address" :size="12" />
      </template>
      <template v-else>
        <span class="label" :title="target.mode === 'page' ? 'Paste this address into the TeleCanvas page' : 'Open this address on the display'">{{ target.mode === "page" ? "Address for the page" : "Address to open" }}</span>
        <UiNumberField v-if="target.mode === 'host'" class="port" :model-value="target.port" label="Port" :min="1" :max="65535" :step="1" :digits="0"
          @update:model-value="emit('choose', { port: $event })" />
        <StateGlyph v-if="onlyHere" state="warning" title="Only pages on this Mac can connect; the plug in the title bar opens it to the LAN" :size="12" />
        <UiSelect v-if="urls.length > 1" class="url" :model-value="url" title="Address" label="Address" :options="urls.map(value => ({ value, label: value }))" @update:model-value="chosen = $event" />
        <span v-else-if="url" class="url" :title="url">{{ url }}</span>
        <span v-else-if="target.mode === 'host' && host.error" class="url fault" :title="host.error"><StateGlyph state="fault" :size="12" /> {{ listenCode(host.error) }}</span>
        <span v-else class="url off">—</span>
        <CopyButton :text="url" title="Copy" :disabled="!url" />
      </template>
    </div>

    <div v-for="{ name, label, state, code, title, cells } in rows" :key="name" class="line" :class="name">
      <span class="label" :title="name === 'target' ? 'Calibration target' : undefined">{{ label }}</span>
      <StateGlyph :state="name === 'target' && showing ? 'pending' : state" :title="title" />
      <span class="cells">
        <span v-if="name === 'panel'" class="viewers"></span>
        <UiSelect v-if="name === 'panel'" class="panel-size" :model-value="panel" title="The panel's own resolution, from its data sheet" label="Panel resolution" :disabled="locked || !viewer || !displayKey(viewer)"
          :options="[{ value: '', label: '—' }, ...panels.map(value => ({ value, label: value.replace('x', '×') }))]" @update:model-value="choosePanel($event)" />
        <span v-for="one in cells" :key="one.name" class="cell" :class="[one.name, { none: one.text === '—' }]" :title="one.title">{{ one.text }}</span>
      </span>
      <span class="code" :class="state" :title="title">{{ code }}</span>
      <span class="act">
        <UiButton v-if="name === 'display' && canListen" class="plug" variant="quiet" title="The connector is off · open it" aria-label="Open the connector" @click="emit('connector')"><PlugIcon plug="hollow" /></UiButton>
        <template v-if="name === 'target'">
          <UiButton variant="quiet" icon="play" :title="hindrance ? `${hindrance.code} · ${hindrance.title}` : canvas.target ? 'Show it again' : 'Show the calibration target'" aria-label="Show the calibration target"
            :disabled="locked || !!hindrance" :pending="showing" @click="emit('showTarget')" />
          <UiButton variant="quiet" icon="close" title="Back to the app's canvas" aria-label="Clear the calibration target" :disabled="locked || !canvas.target" @click="emit('clearTarget')" />
        </template>
      </span>
    </div>
  </section>
</template>

<style scoped>
.canvas-readout { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--sp-2); container-type: inline-size; max-inline-size: 88ch; }
.line { display: flex; align-items: center; gap: var(--sp-8); block-size: var(--h-control); white-space: nowrap; }
.label { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; color: var(--text-muted); }
.cell, .code, .url { font: var(--fs-body)/var(--h-caption) var(--ui-mono); font-variant-numeric: tabular-nums; }
.cells { flex: none; display: flex; gap: var(--sp-8); inline-size: calc(var(--w-slider) + var(--w-select)); }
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
.act { flex: none; display: flex; justify-content: end; inline-size: calc(2 * var(--h-control)); }
.address { position: relative; }
.address .label:has(+ .server) { flex-shrink: 0; min-inline-size: max-content; }
.server { inline-size: 42ch; min-inline-size: 20ch; }
.address .bad { position: absolute; inset-inline-end: var(--sp-8); }
.compact .label { flex: 0 0 7ch; }
.compact .code { flex: 1; }
.plug { inline-size: var(--ui-control-height); padding: 0; }
.port { flex: none; inline-size: var(--w-label); }
.url { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
span.url { user-select: text; }
.panel-size { inline-size: 14ch; font: var(--fs-body)/var(--h-caption) var(--ui-mono); }
.off { color: var(--text-faint); }
@container (max-width: 640px) {
  .cells { inline-size: var(--w-scope); }
  .line { gap: var(--sp-4); }
  .label { font-size: var(--fs-body); }
  .density, .method { display: none; }
  .compact .cells { inline-size: var(--w-slider-min); gap: var(--sp-4); }
  .compact .cell, .compact .code, .compact .panel-size { font-size: var(--fs-label); }
}
</style>
