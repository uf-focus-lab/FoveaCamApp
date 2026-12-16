<script setup lang="ts">
import { ref } from "vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiChart from "@src/ui/UiChart.vue";
import Plot from "@src/ui/Plot.vue";
import PlotRange from "@src/ui/PlotRange.vue";
import UiDialog from "@src/ui/UiDialog.vue";
import UiButton from "@src/ui/UiButton.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import TitleBarButton from "@src/components/TitleBarButton.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import RunState from "@src/components/RunState.vue";
import SavePathField from "@src/components/SavePathField.vue";
import "@src/ui/native-controls.css";

const theme = new URLSearchParams(location.search).get("theme") === "light" ? "light" : "dark";
const size = ref(60), ratio = ref(1), gain = ref(10);
const wave = Array.from({ length: 80 }, (_, i) => [i / 8, i > 30 && i < 36 ? null : Math.sin(i / 6) * 4] as const);
const lone = [[2.5, 3] as const, [2.6, null] as const, [6, -3] as const, [6.1, null] as const];
const dir = ref("/Volumes/Data/FoveaCam/2026-12-16"), name = ref("drift-0001"), valid = ref(false);
const dialog = ref(new URLSearchParams(location.search).has("dialog"));
</script>

<template>
  <div class="kit native-controls ui-controls" :class="theme">
    <section class="row">
      <TitleBarButton icon="record" title="Record" />
      <TitleBarButton icon="camera" title="Capture" state="active" />
      <TitleBarButton icon="refresh" title="Reset" state="pending" />
      <TitleBarButton icon="warning" title="Errors" state="error" :badge="3" />
      <TitleBarButton icon="chart" title="Profiler" disabled-reason="Offline" />
      <span class="gap"></span>
      <StateGlyph state="idle" title="Idle" />
      <StateGlyph state="pending" title="Pending" />
      <StateGlyph state="ok" title="OK" />
      <StateGlyph state="warning" title="Warning" />
      <StateGlyph state="fault" title="Fault" />
      <span class="gap"></span>
      <RunState state="idle" subject="servo" />
      <RunState state="starting" subject="servo" />
      <RunState state="running" subject="servo" />
      <RunState state="warning" subject="servo" reason="Low score" />
      <RunState state="fault" subject="servo" reason="Port lost" />
      <span class="gap"></span>
      <ConfirmPopover id="confirm" icon="reset" action="Discard capture" danger />
    </section>
    <section class="sliders">
      <RangeSlider v-model="size" label="Marker size" unit="mm" :digits="1" editable :min="10" :max="120" :neutral="60" :step="1" />
      <RangeSlider v-model="ratio" label="Center marker" unit="×" :digits="2" editable :min="0.2" :max="1.2" :neutral="1" :step="0.02" />
      <RangeSlider id="edit" v-model="gain" label="Servo gain" :digits="0" editable :min="1" :max="64" :neutral="10" :step="1" />
      <RangeSlider v-model="gain" label="Disabled" :digits="0" :min="1" :max="64" disabled />
    </section>
    <section class="row">
      <SavePathField v-model:dir="dir" v-model:name="name" v-model:valid="valid" ext=".fcap" style="flex: 1" />
      <UiButton variant="primary" :disabled="!valid">Save</UiButton>
    </section>
    <section class="charts">
      <div class="chart"><UiChart label="Wave" :x="[0, 10]" :y="[-5, 5]" x-unit="s" y-unit="V">
        <PlotRange :from="4" :to="5.5" /><Plot :samples="wave" /><Plot :samples="lone" color="var(--warn)" />
      </UiChart></div>
      <div class="chart"><UiChart label="Empty" :x="[0, 10]" :y="[0, 100]" x-unit="Hz" y-unit="dB" empty="No sweep yet" /></div>
    </section>
    <UiDialog v-model:open="dialog" title="Export">
      <SavePathField v-model:dir="dir" v-model:name="name" ext=".mp4" />
      <template #actions><UiButton @click="dialog = false">Cancel</UiButton><UiButton variant="primary">Export</UiButton></template>
    </UiDialog>
  </div>
</template>

<style scoped>
.kit {
  position: fixed; inset: 0; overflow: auto;
  display: grid; align-content: start; gap: 20px; padding: 20px;
  background: var(--bg-app); color: var(--text);
}
.kit.light {
  --bg-app: #f2f3f5; --bg-panel-alt: #fbfbfc; --bg-chrome: #e7e9ee; --bg-elevated: #fbfbfc;
  --border: #d3d6de; --border-strong: #aeb4bf; --border-muted: #aeb4bf;
  --text: #1e2531; --text-muted: #545d6c; --text-faint: #7a8291;
  --accent: #2154a6; --accent-bright: #2154a6; --ok: #1b6946; --warn: #825016;
  --danger: #a62430; --danger-text: #a62430;
  --tint-1: #0001; --tint-2: #0002; --tint-3: #0003; --shadow: #0003;
  --ui-primary: #2155b2; --ui-choice-fill: #646a73;
}
.row { display: flex; align-items: center; gap: 8px; }
.gap { inline-size: 16px; }
.sliders { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 16px; --range-slider-height: 24px; }
.charts { display: grid; grid-template-columns: 2fr 1fr; gap: 16px; }
.chart { block-size: 180px; }
</style>
