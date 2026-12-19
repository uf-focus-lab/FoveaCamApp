<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, reactive, watch } from "vue";
import type { Bounded, MirrorRecord } from "core/Motion";
import UiButton from "@src/ui/UiButton.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import PendingWrites from "@src/components/PendingWrites.vue";
import { usePendingWrites } from "@src/components/controller-session";
import type { Status } from "@src/ui/status";
import type { DynamicsResult, Record2, Saved } from "./contract";
import { recordToWrite, unresolvedAxes, type AxisChoice, type AxisChoices, type AxisVerdict } from "./records";
import { LIVE_AXES, LIVE_EYES, type LiveEye } from "./study";

const props = defineProps<{
  stored: Partial<Record<LiveEye, Record2>> | null;
  result: DynamicsResult | null;
  saved: Saved | null;
  saving: boolean;
  error: string;
  /** Verify passed: the records may be saved. */
  verified: boolean;
  /** Fit passed: the records may be saved as provisional. */
  fitted: boolean;
  /** The records came from the simulated rig. */
  sim: boolean;
}>();
const emit = defineEmits<{ save: [provisional: boolean, choices: AxisChoices] }>();

/** The operator's Keep or Replace for each conflicting axis of this result. */
const choices = reactive<AxisChoices>({});
watch(() => props.result, () => { delete choices.L; delete choices.R; });
const choose = (eye: LiveEye, axis: "x" | "y", choice: AxisChoice) => { choices[eye] = { ...choices[eye], [axis]: choice }; };
const asRecord = (r: Record2) => r as unknown as MirrorRecord;
/** What a save writes for an eye under the current choices; null when nothing changes. */
function written(eye: LiveEye): Record2 | null {
  const records = props.result?.records[eye];
  if (!records?.measured) return null;
  if (!records.axes) return records.refined;
  const record = recordToWrite(records.stored && asRecord(records.stored), asRecord(records.measured), records.axes, choices[eye]);
  return record && (record as unknown as Record2);
}
const unresolved = computed(() => LIVE_EYES.flatMap(eye => {
  const axes = props.result?.records[eye]?.axes;
  return axes && props.result?.records[eye]?.measured ? unresolvedAxes(axes, choices[eye]).map(axis => eye + " " + axis.toUpperCase()) : [];
}));
const VERDICT: Record<AxisVerdict, { state: Status; title: string }> = {
  none: { state: "idle", title: "Nothing stored · the fit is written" },
  check: { state: "ok", title: "Checks the stored record: its f₀ lies inside the measured interval, which is too wide to refine it · kept" },
  consistent: { state: "ok", title: "Consistent: the stored f₀ lies inside the measured interval · kept" },
  refines: { state: "ok", title: "Refines: a narrower interval that holds the stored f₀ · written" },
  conflicts: { state: "fault", title: "Conflicts: the stored f₀ lies outside the measured interval" },
};
function verdictOf(eye: LiveEye, axis: "x" | "y") {
  const comparison = props.result?.records[eye]?.axes?.[axis];
  if (!comparison || !props.result?.records[eye]?.measured) return null;
  const choice = choices[eye]?.[axis] ?? null;
  const v = VERDICT[comparison.verdict];
  const range = (i: { min: number; max: number }) => `${i.min.toFixed(0)}–${i.max.toFixed(0)} Hz`;
  const detail = `measured ${range(comparison.measured)}` + (comparison.stored ? ` · stored ${comparison.stored.value.toFixed(0)} Hz` : "");
  const state: Status = comparison.verdict === "conflicts" && choice ? "warning" : v.state;
  return { verdict: comparison.verdict, state, choice,
    title: v.title + " · " + detail + (choice ? ` · ${choice === "keep" ? "keeping the stored axis" : "replacing it with the fit"}` : "") };
}

const fields = [
  { key: "resonanceHz", label: "f₀", unit: "Hz", digits: 0, title: "Resonance (Hz)" },
  { key: "q", label: "Q", unit: "", digits: 1, title: "Quality factor" },
  { key: "delayUs", label: "τ", unit: "µs", digits: 0, title: "Delay (µs)" },
  { key: "gainRadPerVolt", label: "g", unit: "mrad/V", digits: 2, scale: 1000, title: "Gain (mrad/V)" },
] as const;

const interval = (b: Bounded, scale = 1) => typeof b === "number" ? { value: b * scale, min: b * scale, max: b * scale }
  : { value: b.value * scale, min: (b.min ?? b.value) * scale, max: (b.max ?? b.value) * scale };

type Column = { kind: string; title: string; record: Record2 | null; was?: Record2 | null; verdicts?: boolean };
const rows = computed(() => LIVE_EYES.flatMap(eye => {
  const records = props.result?.records[eye];
  const before = props.saved?.before?.[eye] ?? null;
  const readBack = props.saved?.readBack ? props.stored?.[eye] ?? null : null;
  // After a save the controller column is read back and compared with what it replaced.
  const columns: Column[] = readBack ? [
    { kind: "Before", title: "Controller records the save replaced", record: before },
    ...(records ? [{ kind: "Measured", title: "This run's fit alone", record: records.measured }] : []),
    { kind: "Controller", title: "Read back from the controller after the save", record: readBack, was: before, verdicts: true },
  ] : [
    { kind: "Controller", title: "Stored on the controller", record: records?.stored ?? props.stored?.[eye] ?? null },
    ...(records ? [{ kind: "Measured", title: "This run's fit alone", record: records.measured },
      { kind: "Saved as", title: "What a save writes: a refining or replaced axis from the fit, every other axis as stored",
        record: written(eye) ?? records.stored, was: records.stored, verdicts: true }] : []),
  ];
  if (!columns.some(c => c.record)) return [];
  return [{ eye, provisional: !!records?.provisional, columns: columns.map(({ kind, title, record, was, verdicts }) => ({ kind, title,
    axes: LIVE_AXES.map(axis => ({ axis, verdict: verdicts ? verdictOf(eye, axis) : null, cells: fields.map(f => {
      if (!record) return null;
      const scale = "scale" in f ? f.scale : 1;
      const i = interval(record[axis][f.key] as Bounded, scale);
      const old = was ? interval(was[axis][f.key] as Bounded, scale) : null;
      const range = (b: { min: number; max: number }) => b.min.toFixed(f.digits) + " – " + b.max.toFixed(f.digits);
      const changed = !!old && (old.value.toFixed(f.digits) !== i.value.toFixed(f.digits) || range(old) !== range(i));
      return { text: i.value.toFixed(f.digits), changed,
        title: f.label + " " + range(i) + " " + f.unit + (old && changed ? ` · was ${old.value.toFixed(f.digits)} (${range(old)})` : ""),
        wide: i.max - i.min > 0.2 * Math.abs(i.value) };
    }) })) })) }];
}));
const savedTitle = computed(() => props.saved && (props.saved.provisional ? "Saved provisional " : "Saved ") +
  new Date(props.saved.at).toLocaleTimeString());
const hasRecords = computed(() => LIVE_EYES.some(eye => props.result?.records[eye]?.measured));
const changes = computed(() => LIVE_EYES.some(eye => written(eye)));
const SIM = "Simulated run · not saved";
const resolved = computed(() => !unresolved.value.length);
const canSave = computed(() => hasRecords.value && changes.value && resolved.value && props.verified && !props.sim);
const canOverride = computed(() => hasRecords.value && changes.value && resolved.value && props.fitted && !props.verified &&
  !props.sim && !props.saving);
const UNRESOLVED = () => "Choose Keep or Replace for " + unresolved.value.join(", ");
const saveTitle = computed(() => props.sim ? SIM : props.saved ? savedTitle.value!
  : !resolved.value ? UNRESOLVED() : hasRecords.value && !changes.value ? "Nothing to write: the stored records stand"
  : canSave.value ? "Write the verified records to the controller" : "Unlocks when Verify passes");
const overrideReason = computed(() => props.sim ? SIM : props.verified ? "Verify passed · use Save records"
  : !props.fitted ? "Available once Fit passes" : !resolved.value ? UNRESOLVED()
  : !changes.value ? "Nothing to write" : props.saving ? "Saving" : "");
const save = (provisional: boolean) => emit("save", provisional, JSON.parse(JSON.stringify(choices)) as AxisChoices);
const pending = usePendingWrites();
</script>

<template>
  <section class="records" aria-label="Mirror records">
    <table>
      <thead>
        <tr><th /><th /><th /><th v-for="f in fields" :key="f.key" :title="f.title">{{ f.label }}</th><th /></tr>
      </thead>
      <tbody v-if="!rows.length">
        <tr v-for="(axis, i) in LIVE_AXES" :key="axis" :class="{ first: i === 0 }">
          <th>{{ i === 0 ? '—' : '' }}</th><th /><th class="axis">{{ axis.toUpperCase() }}</th>
          <td v-for="f in fields" :key="f.key">—</td><td />
        </tr>
      </tbody>
      <tbody v-for="row in rows" :key="row.eye">
        <template v-for="column in row.columns" :key="column.kind">
          <tr v-for="(a, i) in column.axes" :key="a.axis" :class="{ first: i === 0 }">
            <th v-if="i === 0" :rowspan="2" :class="row.eye === 'L' ? 'left' : 'right'">{{ row.eye }}</th>
            <th v-if="i === 0" :rowspan="2" class="kind" :title="column.title">{{ column.kind }}</th>
            <th class="axis">{{ a.axis.toUpperCase() }}</th>
            <td v-for="(cell, k) in a.cells" :key="k" :title="cell?.title" :class="{ wide: cell?.wide, changed: cell?.changed }">
              {{ cell?.text ?? '—' }}</td>
            <td class="verdict">
              <span v-if="a.verdict" class="verdict-cell">
                <StateGlyph :state="a.verdict.state" :title="a.verdict.title" :size="12" />
                <template v-if="a.verdict.verdict === 'conflicts' && !saved">
                  <UiButton variant="quiet" :pressed="a.verdict.choice === 'keep'" title="Keep the stored axis"
                    @click="choose(row.eye, a.axis, 'keep')">Keep</UiButton>
                  <ConfirmPopover icon="reverse" :action="`Replace stored ${row.eye} ${a.axis.toUpperCase()} with the fit?`"
                    @confirm="choose(row.eye, a.axis, 'replace')" />
                  <span :class="['choice', { hidden: a.verdict.choice !== 'replace' }]">replace</span>
                </template>
              </span>
            </td>
          </tr>
        </template>
      </tbody>
    </table>
    <span class="save-row" :class="{ hidden: !hasRecords }">
      <UiButton class="save" :variant="canSave ? 'primary' : 'default'" icon="file-export" :pending="saving" :disabled="!canSave"
        :title="saveTitle" @click="save(false)">{{ saved && !saved.provisional ? 'Saved' : 'Save records' }}</UiButton>
      <ConfirmPopover icon="warning" action="Overwrite controller records without Verify?" :disabled="!canOverride"
        :disabled-reason="overrideReason" @confirm="save(true)" />
      <span class="provisional-mark" :class="{ hidden: !saved?.provisional }" :title="savedTitle ?? undefined">provisional</span>
      <StateGlyph :class="{ hidden: !error }" state="fault" :title="error || undefined" />
      <PendingWrites :count="pending" />
    </span>
  </section>
</template>

<style scoped>
.records { display: flex; gap: 12px; align-items: flex-start; font: 11px var(--font-mono); font-variant-numeric: tabular-nums; }
table { border-collapse: collapse; }
th, td { padding: 1px 6px; text-align: right; white-space: nowrap; }
thead th, .kind, .axis { color: var(--text-muted); font-weight: normal; }
tr.first > * { border-top: 1px solid var(--border); }
.left { color: var(--role-l); }
.right { color: var(--role-r); }
.kind { text-align: left; }
.wide { color: var(--warn); }
.verdict { text-align: left; }
.verdict-cell { display: inline-flex; align-items: center; gap: 4px; }
.choice { color: var(--warn); }
.changed { font-weight: 600; color: var(--text-strong); box-shadow: inset 2px 0 0 var(--accent); }
.changed.wide { color: var(--warn); }
.save-row { display: inline-flex; align-items: center; gap: 6px; }
.save { min-width: 9em; }
.provisional-mark { color: var(--warn); }
.hidden { visibility: hidden; }
</style>
