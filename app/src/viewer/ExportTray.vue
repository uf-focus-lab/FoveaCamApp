<script setup lang="ts">
// Title-bar EXPORT PROGRESS tray. Shows OVERALL progress across active exports;
// hover expands to a per-stream status report (name, %, fps/eta, state). Follows
// the title bar's icon-button language. Layout-stable + instant (no slide).
import { computed } from "vue";
import TitleBarButton from "../components/TitleBarButton.vue";
import UiButton from "../ui/UiButton.vue";
import "../ui/native-controls.css";
import type { ExportOverview } from "./export/types";

const props = defineProps<{
  overview: ExportOverview;
  /** A live capture session is running — the report shows a one-line note
   *  (addendum); no behavioral change to exports. */
  sessionActive: boolean;
}>();

const emit = defineEmits<{ (e: "abort", id: number): void; (e: "clear"): void }>();

const active = computed(() => props.overview.active);
/** Any terminal (done/failed/aborted) job — gates the "Clear finished"
 *  affordance so results never pin the tray with no exit. */
const hasFinished = computed(() =>
  props.overview.jobs.some((j) => j.state !== "running" && j.state !== "queued"),
);
const overallPct = computed(() =>
  props.overview.overall == null ? null : Math.round(props.overview.overall * 100),
);

function pct(p: number | null): string {
  return p == null ? "—" : `${Math.round(p * 100)}%`;
}
function eta(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec)) return "";
  if (sec < 60) return `${Math.ceil(sec)}s`;
  const m = Math.floor(sec / 60);
  return `${m}m ${Math.ceil(sec % 60)}s`;
}
const STATE_LABEL: Record<string, string> = {
  queued: "queued",
  running: "running",
  done: "done",
  failed: "failed",
  aborted: "aborted",
};
</script>

<template>
  <div class="tray" v-if="overview.jobs.length > 0">
    <TitleBarButton class="trigger" icon="record" title="Exports" :state="active > 0 ? 'active' : 'idle'" :badge="active" />
    <span v-if="overallPct != null" class="pct">{{ overallPct }}%</span>

    <!-- Hover report: instant, no animation; anchored below the trigger. -->
    <div class="report ui-controls native-controls ui-small">
      <div class="report-head">
        Exports
        <span v-if="active > 0" class="count">· {{ active }} active</span>
        <UiButton v-if="hasFinished" class="clear" variant="quiet" icon="clear-list" title="Remove finished exports from this list" @click="emit('clear')">Clear finished</UiButton>
      </div>
      <div v-if="sessionActive" class="note">
        A live capture session is running — exports may be slower.
      </div>
      <ul class="jobs">
        <li v-for="j in overview.jobs" :key="j.id" class="job" :class="j.state">
          <div class="job-line">
            <span class="dot" :class="j.state" />
            <span class="name" :title="j.channel">{{ j.name }}</span>
            <span class="state">{{ STATE_LABEL[j.state] }}</span>
            <UiButton
              v-if="j.state === 'running' || j.state === 'queued'"
              icon="close"
              variant="quiet"
              title="Abort export"
              aria-label="Abort export"
              @click="emit('abort', j.id)"
            />
          </div>
          <div class="bar" v-if="j.state === 'running' || j.state === 'queued'">
            <div class="fill" :style="{ width: (j.progress != null ? j.progress * 100 : 0) + '%' }" />
          </div>
          <div class="sub">
            <span v-if="j.state === 'running'">{{ pct(j.progress) }} · {{ Math.round(j.fps) }} fps<span v-if="eta(j.etaSec)"> · {{ eta(j.etaSec) }} left</span></span>
            <span v-else-if="j.state === 'failed'" class="err" :title="j.error">{{ j.error || "failed" }}</span>
            <span v-else-if="j.state === 'done'">complete</span>
            <span v-else-if="j.state === 'aborted'">aborted</span>
            <span v-else>waiting…</span>
          </div>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped lang="scss">
.tray {
  position: relative;
  display: flex;
  align-items: center;
  -webkit-app-region: no-drag;
  &:hover .report { display: block; }
}
.pct { font-size: var(--fs-label); color: var(--text-muted); }
.report {
  display: none;
  position: absolute;
  top: 100%;
  right: 0;
  margin-top: var(--sp-4);
  width: calc(var(--w-slider) + var(--w-label));
  max-width: 90vw;
  // One floating-panel language with the stats popover (elevated surface, 6px
  // radius, matching shadow).
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  box-shadow: 0 6px 22px var(--shadow);
  padding: var(--sp-8) var(--sp-8);
  z-index: 40;
  color: var(--text);
  cursor: default;
}
.report-head {
  display: flex;
  align-items: baseline;
  gap: var(--sp-4);
  font-weight: var(--fw-strong);
  margin-bottom: var(--sp-4);
  .count { color: var(--text-muted); font-weight: var(--fw-text); }
  .clear { margin-inline-start: auto; }
}
.note {
  color: var(--warn);
  font-size: var(--fs-label);
  margin-bottom: var(--sp-6);
}
.jobs { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--sp-6); }
.job-line {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: var(--fs-label); }
  .state { color: var(--text-faint); font-size: var(--fs-label); }
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-faint);
  flex: 0 0 auto;
  &.running { background: var(--accent-bright); }
  &.done { background: var(--ok); }
  &.failed { background: var(--danger); }
  &.aborted { background: var(--text-faint); }
  &.queued { background: var(--warn); }
}
.bar {
  height: 3px;
  background: var(--bg-panel-alt);
  border-radius: var(--radius);
  overflow: hidden;
  margin: var(--sp-2) 0;
  .fill { height: 100%; background: var(--accent); }
}
.sub {
  font-size: var(--fs-label);
  color: var(--text-muted);
  .err { color: var(--danger-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; max-width: 100%; }
}
</style>
