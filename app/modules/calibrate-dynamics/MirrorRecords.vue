<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import { computed, onMounted, onUnmounted, ref, useTemplateRef, watch } from "vue";
import type { Bounded, MirrorRecord } from "core/Motion";
import UiButton from "@src/ui/UiButton.vue";
import UiPopover from "@src/ui/UiPopover.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import PendingWrites from "@src/components/PendingWrites.vue";
import { usePendingWrites } from "@src/components/controller-session";
import type { Status } from "@src/ui/status";
import type { DynamicsResult, Record2, Saved } from "./contract";
import KeepReplace from "./KeepReplace.vue";
import { CONFIRM_HALF_WIDTH, PARAM_NAME, recordToVerify, recordToWrite, unresolvedAxes, writesAxis, type AxisChoice, type RecordsSlot, type AxisChoices, type AxisComparison,
  type AxisVerdict, type Param } from "./records";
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
  /** The operator's Keep or Replace per conflicting axis, held by the session. */
  choices: AxisChoices;
  /** A step is running: answers wait. */
  busy: boolean;
  /** Eyes Verify found wider with the new records than with the stored ones. */
  regressions: string[];
  /** A run holds the rig: answers may change. */
  running: boolean;
}>();
const emit = defineEmits<{ save: [provisional: boolean]; choose: [eye: LiveEye, axis: "x" | "y", choice: AxisChoice];
  /** Show the ladder panel of a failed axis. */
  ladder: [key: string];
  /** What the save slot shows and what blocks its Save: the window's primary mirrors it. */
  slot: [state: RecordsSlot] }>();
/** Every field, where the window has the height for it, until the operator says otherwise. */
const chosen = ref<boolean | null>(null);
const tall = ref((globalThis.innerHeight ?? 0) >= 700);
const fitWindow = () => { tall.value = innerHeight >= 700; };
onMounted(() => addEventListener("resize", fitWindow));
onUnmounted(() => removeEventListener("resize", fitWindow));
const expanded = computed({ get: () => chosen.value ?? tall.value, set: open => { chosen.value = open; } });

const choices = computed(() => props.choices);
const choose = (eye: LiveEye, axis: "x" | "y", choice: AxisChoice) => emit("choose", eye, axis, choice);
const asRecord = (r: Record2) => r as unknown as MirrorRecord;
/** What a save writes for an eye under the current choices; null when nothing changes. */
function written(eye: LiveEye): Record2 | null {
  const records = props.result?.records[eye];
  if (!records?.measured) return null;
  if (!records.axes) return records.refined;
  const record = recordToWrite(records.stored && asRecord(records.stored), asRecord(records.measured), records.axes, choices.value[eye]);
  return record && (record as unknown as Record2);
}
const unresolved = computed(() => LIVE_EYES.flatMap(eye => {
  const axes = props.result?.records[eye]?.axes;
  return axes && props.result?.records[eye]?.measured ? unresolvedAxes(axes, choices.value[eye]).map(axis => eye + " " + axis.toUpperCase()) : [];
}));
const VERDICT: Record<AxisVerdict, { state: Status; title: string }> = {
  none: { state: "idle", title: "Nothing stored · the fit is written" },
  "no-evidence": { state: "idle", title: "No evidence: the study cannot bound f₀ · stored kept" },
  unconfirmed: { state: "idle", title: "Cannot confirm: the stored f₀ lies inside the measured interval, which is wider than ±2% · stored kept" },
  consistent: { state: "ok", title: "Consistent: the stored f₀ lies inside a measured interval within ±2% · kept" },
  refines: { state: "ok", title: "Refines: a narrower interval that holds the stored f₀ · written" },
  conflicts: { state: "decide", title: "Conflicts: the stored f₀ lies outside the measured interval · choose Keep or Replace" },
  failed: { state: "fault", title: "Ladder failed · stored kept" },
};

const ANSWER: Record<AxisChoice, { mark: string; title: string }> = {
  keep: { mark: "◇", title: "Kept as stored" },
  replace: { mark: "→", title: "Replaced by the fit" },
};

const fields = [
  { key: "resonanceHz", label: "f₀", unit: "Hz", digits: 0, title: "Resonance (Hz)" },
  { key: "q", label: "Q", unit: "", digits: 1, title: "Quality factor" },
  { key: "delayUs", label: "τ", unit: "µs", digits: 0, title: "Delay (µs)" },
  { key: "gainRadPerVolt", label: "g", unit: "mrad/V", digits: 2, scale: 1000, title: "Gain (mrad/V)" },
] as const;
type Field = typeof fields[number];
/** In the header, where they fit its column. */
const UNITS: Partial<Record<Field["key"], string>> = { resonanceHz: "Hz", delayUs: "µs" };
const COLUMNS = [
  { kind: "controller", label: "Controller", title: "Stored on the controller when this run started" },
  { kind: "measured", label: "Measured", title: "This run's fit alone" },
  { kind: "saved", label: "Saved as", title: "What a save writes: a refining or replaced axis from the fit, every other axis as stored · after a save, read back from the controller" },
] as const;

const interval = (b: Bounded, scale = 1) => typeof b === "number" ? { value: b * scale, min: b * scale, max: b * scale }
  : { value: b.value * scale, min: (b.min ?? b.value) * scale, max: (b.max ?? b.value) * scale };
const range = (b: { min: number; max: number }, digits: number) => b.min.toFixed(digits) + " – " + b.max.toFixed(digits);
const sameAxis = (a: Record2 | null, b: Record2 | null, axis: "x" | "y") =>
  !!a && !!b && fields.every(f => JSON.stringify(a[axis][f.key]) === JSON.stringify(b[axis][f.key]));

/** One value of a column. `gap`: in Measured, why the value is no
 *  measurement; in Saved as, why a written axis keeps it as stored. */
function cell(record: Record2 | null, axis: "x" | "y", f: Field, was: Record2 | null, gap: string | null = null, kept: string | null = null) {
  if (!record) return null;
  const scale = "scale" in f ? f.scale : 1;
  const i = interval(record[axis][f.key] as Bounded, scale);
  const old = was ? interval(was[axis][f.key] as Bounded, scale) : null;
  const changed = !!old && (old.value.toFixed(f.digits) !== i.value.toFixed(f.digits) || range(old, f.digits) !== range(i, f.digits));
  return { text: gap && !kept && f.key === "delayUs" ? "—" : i.value.toFixed(f.digits), changed, warn: !!gap && !kept, kept: !!gap && !!kept,
    title: f.label + " " + range(i, f.digits) + " " + f.unit + (old && changed ? ` · was ${old.value.toFixed(f.digits)} (${range(old, f.digits)})` : "")
      + (gap ? (kept ? ` · ${kept}: the fit's ${PARAM_NAME[f.key as Param]} ${gap}` : ` · not a measurement: ${gap}`) : "") };
}

/** Whether `saved` describes this result's save. */
const savedHere = computed(() => !!props.saved && !!props.result);
const rows = computed(() => LIVE_EYES.map(eye => {
  const records = props.result?.records[eye];
  const controller = records ? records.stored : props.stored?.[eye] ?? null;
  const measured = records?.measured ?? null;
  const readBack = savedHere.value && props.saved!.readBack ? props.stored?.[eye] ?? null : null;
  const savedAs = readBack ?? (records ? written(eye) ?? records.stored : null);
  // Before an answer, Verify flies the fit on a conflicting axis: the row shows that, not the stored value Save would keep.
  const flies = records?.measured && records.axes && !savedHere.value
    ? recordToVerify(records.stored && asRecord(records.stored), asRecord(records.measured), records.axes, choices.value[eye]) as unknown as Record2 : null;
  return { eye, provisional: !!records?.provisional, axes: LIVE_AXES.map(axis => {
    const comparison = records?.measured ? records.axes?.[axis] ?? null : null;
    const unchanged = !!savedAs && sameAxis(savedAs, controller, axis);
    const choice = choices.value[eye]?.[axis] ?? null;
    const open = comparison?.verdict === "conflicts" && !choice && !!flies;
    const shown = open ? flies : savedAs;
    const failed = comparison?.verdict === "failed" ? comparison.failed ?? "no fit" : null;
    let fate: { state: Status | null; mark: string; title: string; conflict: boolean; loose: string | null; hatch?: boolean };
    if (savedHere.value) {
      fate = unchanged ? { state: null, mark: "=", title: "Unchanged on the controller", conflict: false, loose: null }
        : { state: "ok", mark: "", title: "Written to the controller", conflict: false, loose: null };
    } else if (comparison) {
      const v = VERDICT[comparison.verdict];
      const detail = `measured ${range(comparison.measured, 0)} Hz` + (comparison.stored ? ` · stored ${comparison.stored.value.toFixed(0)} Hz` : "");
      const neutral = comparison.verdict === "no-evidence" || comparison.verdict === "unconfirmed";
      // A conflict whose own interval is wide contradicts the stored f₀ without replacing it by a precise one.
      const loose = comparison.verdict === "conflicts" && comparison.halfWidthPct > 100 * CONFIRM_HALF_WIDTH
        ? `±${comparison.halfWidthPct.toFixed(0)}%` : null;
      const conflict = comparison.verdict === "conflicts";
      const answer = conflict && choice ? ANSWER[choice] : null;
      const chosen = answer ? " · " + answer.title : "";
      // Verify flew the record on the rig: that settles the axis whatever the fit alone could say, once any conflict is answered.
      fate = failed ? { state: "fault", mark: "", title: `${eye} ${axis.toUpperCase()} ladder failed: ${failed} · the stored axis is kept and flown`,
        conflict: false, loose: null }
        : conflict && !choice ? { state: props.running ? "decide" : null, mark: props.running ? "" : "⇄", title: v.title + " · " + detail + (props.verified ? " · Verify passed" : ""), conflict, loose }
        : props.verified ? { state: "ok", mark: "", title: "Verified on the rig · fit: " + v.title + " · " + detail + chosen, conflict, loose }
        : answer ? { state: null, mark: answer.mark, title: v.title + " · " + detail + chosen, conflict, loose }
        : { state: neutral ? null : v.state, mark: comparison.verdict === "unconfirmed" ? "?" : "", hatch: comparison.verdict === "no-evidence",
          title: v.title + " · " + detail, conflict, loose };
    } else fate = { state: null, mark: "", title: "", conflict: false, loose: null };
    const gap = (f: Field) => comparison?.gaps[f.key as Param] ?? null;
    const writes = !!comparison && !savedHere.value && writesAxis(comparison, choice ?? undefined);
    return { axis, unchanged: !!shown && sameAxis(shown, controller, axis), open, failed, fate, choice,
      noEvidence: !props.verified && (comparison?.verdict === "no-evidence" || comparison?.verdict === "unconfirmed"),
      columns: { controller: fields.map(f => cell(controller, axis, f, null)),
        measured: fields.map(f => failed ? null : cell(measured, axis, f, null, gap(f))),
        saved: fields.map(f => cell(shown, axis, f, controller, writes ? gap(f) : null,
          controller ? "kept as stored" : f.key === "resonanceHz" || f.key === "q" ? "the nominal mirror's" : null)) } };
  }) };
}));
const hasRecords = computed(() => props.result?.status !== "rejected" && LIVE_EYES.some(eye => props.result?.records[eye]?.measured));
const changes = computed(() => LIVE_EYES.some(eye => written(eye)));
const SIM = "Simulated run · not saved";
const resolved = computed(() => !unresolved.value.length);
const canSave = computed(() => hasRecords.value && changes.value && resolved.value && props.verified && !props.sim);
const canOverride = computed(() => hasRecords.value && changes.value && resolved.value && props.fitted && !props.verified &&
  !props.sim && !props.saving);
const UNRESOLVED = () => "Choose Keep or Replace for " + unresolved.value.join(", ");

/** The save slot shows one of: the Save button, "Records stand" once Verify
 *  passed, "Records unconfirmed" before it, or "Saved hh:mm". */
const slot = computed<"save" | "stand" | "unconfirmed" | "saved">(() => savedHere.value && props.saved!.state === "saved" ? "saved"
  : hasRecords.value && !changes.value && resolved.value ? props.verified ? "stand" : "unconfirmed" : "save");
const confirmedAxes = computed(() => LIVE_EYES.flatMap(eye => LIVE_AXES.map(axis => props.result?.records[eye]?.axes?.[axis]?.verdict))
  .filter(v => v !== undefined));
const unconfirmedTitle = computed(() => {
  const n = confirmedAxes.value.filter(v => v === "consistent" || v === "refines").length;
  return `Nothing to write · ${n} of ${confirmedAxes.value.length} axes confirmed by the fit · the stored records stand once Verify passes`;
});
const savedTime = computed(() => props.saved ? new Date(props.saved.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
const savedTitle = computed(() => props.saved ? (props.saved.provisional ? "Saved provisional, without Verify, " : "Saved ")
  + new Date(props.saved.at).toLocaleTimeString() + (props.saved.readBack ? " · read back from the controller" : "") : "");
/** What keeps Save shut, shown in the button: open choices, then Verify. */
const blocker = computed(() => props.sim || !hasRecords.value ? null
  : !resolved.value ? { icon: "reverse", count: unresolved.value.length, decide: true }
  : !props.verified ? { icon: "lock", count: null, decide: false } : null);
const saveTitle = computed(() => props.sim ? SIM : !resolved.value ? UNRESOLVED()
  : canSave.value ? (props.regressions.length ? "Verify spread wider than with the stored records: " + props.regressions.join(" · ")
    + " · writes anyway" : "Write the verified records to the controller") : "Unlocks when Verify passes");
const overrideReason = computed(() => props.sim ? SIM : props.verified ? "Verify passed · use Save"
  : !props.fitted ? "Available once Fit passes" : !resolved.value ? UNRESOLVED()
  : !changes.value ? "Nothing to write" : props.saving ? "Saving" : "");
/** Emitted once per change of value: the parent re-renders on each. */
const slotState = computed(() => JSON.stringify({ slot: slot.value, canSave: canSave.value, blocker: blocker.value,
  worse: canSave.value && props.regressions.length > 0, title: saveTitle.value }));
watch(slotState, state => emit("slot", JSON.parse(state) as RecordsSlot), { immediate: true });
const replaceAction = (eye: LiveEye, axis: "x" | "y", loose: string | null) =>
  `Replace stored ${eye} ${axis.toUpperCase()} with the fit` + (loose ? ` (f₀ ${loose})` : "") + "?";
const pending = usePendingWrites();
const provisionalOpen = ref(false);
const provisionalTrigger = useTemplateRef<HTMLButtonElement>("provisionalTrigger");
const PROVISIONAL_ACTION = "Overwrite controller records without Verify?";
function confirmProvisional() {
  provisionalOpen.value = false;
  emit("save", true);
}
const f0 = (c: ReturnType<typeof cell>) => c?.text ?? "—";
/** A change that rounds to the same shown f₀. */
const near = (a: { unchanged: boolean; columns: { controller: ReturnType<typeof cell>[]; saved: ReturnType<typeof cell>[] } }) =>
  !a.unchanged && !!a.columns.saved[0] && f0(a.columns.controller[0]) === f0(a.columns.saved[0]);
</script>

<template>
  <section class="records" aria-label="Mirror records">
    <UiButton class="expand" variant="quiet" :icon="expanded ? 'chevron-up' : 'chevron-down'" :title="expanded ? 'Show resonance only' : 'Show every field'"
      @click="expanded = !expanded" />
    <table v-if="!expanded" class="compact">
      <tbody title="Resonance per axis: stored on the controller → what a save writes (= unchanged), Hz">
        <tr v-for="row in rows" :key="row.eye">
          <th><UiCameraMark :role="row.eye" /></th>
          <td class="pair">
            <span v-for="a in row.axes" :key="a.axis" class="axis-pair" :class="{ faded: a.noEvidence }">
              <span class="axis">{{ a.axis.toUpperCase() }}</span>
              <span class="num" :title="a.columns.controller[0]?.title">{{ f0(a.columns.controller[0]) }}</span>
              <span class="mark" :class="{ open: a.open && running }" :title="a.open ? 'Unanswered · Verify flies the fit · Save waits for Keep or Replace' : a.unchanged ? 'Unchanged' : near(a) ? 'Changes below the shown precision' : 'Changes'">{{ !a.columns.saved[0] ? '' : a.unchanged && !a.open ? '=' : near(a) ? '≈' : '→' }}</span>
              <span class="num" :class="{ changed: a.columns.saved[0]?.changed }" :title="a.columns.saved[0]?.title">{{ f0(a.columns.saved[0]) }}</span>
              <span class="fate">
                <StateGlyph v-if="a.fate.state" :state="a.fate.state" :title="a.fate.title" :size="12" />
                <span v-else class="mark" :class="{ hatch: a.fate.hatch }" :title="a.fate.title">{{ a.fate.mark }}</span>
                <span class="choice-slot"><button v-if="a.failed" type="button" class="failed-link" :title="a.fate.title + ' · show its ladder'"
                  @click="emit('ladder', row.eye + a.axis.toUpperCase())">kept · ladder failed</button><KeepReplace v-if="a.fate.conflict" :choice="a.choice" :disabled="busy || !running" :ended="!running" :action="replaceAction(row.eye, a.axis, a.fate.loose)"
                  @choose="choose(row.eye, a.axis, $event)" /><span v-if="a.fate.loose" class="loose"
                  :title="`The fit contradicts the stored f₀ but its own interval is ${a.fate.loose}, wider than the ±${100 * CONFIRM_HALF_WIDTH}% the planner needs: Replace trades a narrower stored value for a looser one`">{{ a.fate.loose }}</span></span>
              </span>
            </span>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="full"><table>
      <colgroup><col class="eye" /><col class="axis-name" /><col v-for="i in COLUMNS.length * fields.length" :key="i" class="number" /><col /></colgroup>
      <thead>
        <tr><th /><th /><th v-for="c in COLUMNS" :key="c.kind" :colspan="fields.length" class="group" :title="c.title">{{ c.label }}</th><th /></tr>
        <tr><th /><th />
          <template v-for="c in COLUMNS" :key="c.kind"><th v-for="f in fields" :key="f.key" :title="f.title" :class="{ start: f.key === 'resonanceHz' }">{{ f.label }}<small v-if="UNITS[f.key]">{{ UNITS[f.key] }}</small></th></template>
          <th /></tr>
      </thead>
      <tbody v-for="row in rows" :key="row.eye">
        <tr v-for="(a, i) in row.axes" :key="a.axis" :class="{ first: i === 0, faded: a.noEvidence }">
          <th v-if="i === 0" :rowspan="2"><UiCameraMark :role="row.eye" /></th>
          <th class="axis">{{ a.axis.toUpperCase() }}</th>
          <template v-for="c in COLUMNS" :key="c.kind">
            <td v-for="(v, k) in a.columns[c.kind]" :key="k" :title="v?.title"
              :class="{ warn: v?.warn, kept: v?.kept, changed: v?.changed, start: k === 0, struck: c.kind === 'measured' && a.failed }">{{ v?.text ?? '—' }}</td>
          </template>
          <td class="fate">
            <StateGlyph v-if="a.fate.state" :state="a.fate.state" :title="a.fate.title" :size="12" />
            <span v-else class="mark" :class="{ hatch: a.fate.hatch }" :title="a.fate.title">{{ a.fate.mark }}</span>
            <span class="choice-slot"><button v-if="a.failed" type="button" class="failed-link" :title="a.fate.title + ' · show its ladder'"
              @click="emit('ladder', row.eye + a.axis.toUpperCase())">kept · ladder failed</button><KeepReplace v-if="a.fate.conflict" :choice="a.choice" :disabled="busy || !running" :ended="!running" :action="replaceAction(row.eye, a.axis, a.fate.loose)"
              @choose="choose(row.eye, a.axis, $event)" /><span v-if="a.fate.loose" class="loose"
              :title="`The fit contradicts the stored f₀ but its own interval is ${a.fate.loose}, wider than the ±${100 * CONFIRM_HALF_WIDTH}% the planner needs: Replace trades a narrower stored value for a looser one`">{{ a.fate.loose }}</span></span>
          </td>
        </tr>
      </tbody>
    </table></div>
    <span class="save-row">
      <span class="slot" :class="{ hidden: !hasRecords && !saved }">
        <span v-if="slot === 'save'" class="chip blocker" :class="{ hidden: !blocker || !running, decide: blocker?.decide }" :title="saveTitle">
          <UiIcon :name="blocker?.icon ?? 'lock'" :size="12" />{{ blocker?.count ?? 'Verify' }}</span>
        <span v-else-if="slot === 'stand'" class="chip" title="Nothing to write · Verify passed: the stored records stand">
          <StateGlyph state="ok" :size="12" />Records stand</span>
        <span v-else-if="slot === 'unconfirmed'" class="chip neutral" :title="unconfirmedTitle">
          <span class="mark">?</span>Records unconfirmed</span>
        <span v-else class="chip quiet" :title="savedTitle"><StateGlyph state="ok" :size="12" />Saved {{ savedTime }}</span>
      </span>
      <!-- The override and the mark of a provisional save share one cell: never both at once. -->
      <span class="provisional-cell">
      <button ref="provisionalTrigger" type="button" class="ui-control ui-button ui-button--quiet provisional"
        :class="{ hidden: slot !== 'save' || !fitted }" :disabled="!canOverride" :title="canOverride ? PROVISIONAL_ACTION : overrideReason">Provisional…</button>
      <span class="provisional-mark" :class="{ hidden: slot === 'save' || !saved?.provisional }" :title="savedTitle">provisional</span>
      </span>
      <UiPopover v-model:open="provisionalOpen" :anchor="provisionalTrigger" :label="PROVISIONAL_ACTION">
        <UiButton variant="primary" autofocus @click="confirmProvisional">{{ PROVISIONAL_ACTION }}</UiButton>
      </UiPopover>
      <StateGlyph :class="{ hidden: !error }" state="fault" :title="error || undefined" />
      <PendingWrites :count="pending" />
    </span>
  </section>
</template>

<style scoped>
.records { min-block-size: 0; display: flex; gap: var(--sp-12); align-items: flex-start; font: var(--fs-label) var(--font-mono); font-variant-numeric: tabular-nums; }
table { border-collapse: collapse; color: var(--text-strong); }
th, td { padding: 0 var(--sp-6); block-size: var(--h-row); line-height: var(--h-table-row); text-align: right; white-space: nowrap; }
thead th, .axis, .mark { color: var(--text-muted); font-weight: var(--fw-text); }
/* The same columns whatever the numbers, and rows that hold Keep | Replace. */
.full { flex: 1; min-inline-size: 0; min-block-size: 0; max-block-size: 100%; overflow: hidden auto; scrollbar-width: thin; }
.full table { inline-size: 100%; table-layout: fixed; border-collapse: separate; border-spacing: 0; }
/* The names of the columns stay over the rows that scroll. */
.full thead { position: sticky; inset-block-start: 0; z-index: 1; background: var(--bg-app); }
.full :is(th, td) { box-sizing: border-box; }
.full thead th { block-size: var(--h-table-row); }
.full .eye { inline-size: calc(3ch + 2 * var(--sp-6)); }
.full .axis-name { inline-size: calc(1ch + 2 * var(--sp-6)); }
.full .number { inline-size: calc(5ch + 2 * var(--sp-6)); }
.full tbody :is(th, td) { block-size: var(--h-caption); }
tr.first > * { border-top: 1px solid var(--border); }
.full .group { text-align: left; color: var(--text-muted); font-weight: var(--fw-strong); border-bottom: 1px solid var(--border); }
small { margin-inline-start: var(--sp-4); font-size: inherit; color: var(--text-faint); }
.start { border-left: 1px solid var(--border); }
.warn { color: var(--warn); }
.fate { display: inline-flex; align-items: center; gap: var(--sp-4); min-width: calc(12px + 14ch + 8px); text-align: left; }
td.fate { display: table-cell; }
td.fate > * { vertical-align: middle; }
td.fate > * + * { margin-left: var(--sp-4); }
.mark { display: inline-block; inline-size: 12px; text-align: center; }
.changed { font-weight: var(--fw-strong); color: var(--text); }
.faded > * { opacity: .55; }
.compact { justify-self: start; }
.compact td.pair { text-align: left; padding: 0; }
.axis-pair { display: inline-flex; align-items: center; gap: var(--sp-4); margin-right: var(--sp-12); height: var(--h-control); }
.axis-pair .num { inline-size: 4ch; text-align: right; }
.axis-pair.faded .num { opacity: .55; }
.expand { flex: none; }
.save-row { display: inline-flex; align-items: center; gap: var(--sp-6); }
.slot { display: inline-flex; min-width: var(--w-slider-min); }
.chip { display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-4); min-width: var(--w-slider-min); padding-inline: var(--sp-8); box-sizing: border-box; height: var(--h-control);
  border: 1px solid transparent; border-radius: var(--radius); color: var(--text-strong); }
.chip.blocker { justify-content: flex-start; color: var(--text-muted); }
.chip.blocker.decide { color: var(--decide); font-weight: var(--fw-strong); }
.chip.quiet { border-color: transparent; color: var(--text-muted); }
.chip.neutral { color: var(--text-muted); }
.provisional-cell { display: inline-grid; align-items: center; }
.provisional-cell > * { grid-area: 1 / 1; }
.provisional { padding-inline: var(--sp-8); }
.provisional:not(:disabled) { color: var(--warn); }
.provisional-mark { color: var(--warn); }
.hidden { visibility: hidden; }
/* Beside the full table: under each other, so the table keeps its width in a conflict. */
@media (min-width: 1100px) { .full + .save-row { flex-direction: column; align-items: flex-end; } }
/* Below the width that holds one line, the save row has its own. */
@media (width < 1100px) {
  section.records { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto; justify-content: start; gap: var(--sp-6) var(--sp-12); }
  .save-row { grid-column: 1 / -1; }
}
/* Room for Keep | Replace on every row, filled on a conflict only. */
.choice-slot { display: inline-flex; align-items: center; gap: var(--sp-4); inline-size: 29ch; }
.loose { color: var(--warn); font-variant-numeric: tabular-nums; }
.kept { color: var(--text-muted); text-decoration: underline dotted; }
.struck { color: var(--danger-text); text-decoration: line-through; }
.mark.open { color: var(--decide); }
.mark.hatch { block-size: 9px; inline-size: 9px; box-sizing: border-box; border: 1px solid currentColor; margin-inline: var(--sp-2);
  background: repeating-linear-gradient(45deg, currentColor 0 1px, transparent 1px 3px); }
.failed-link { all: unset; cursor: pointer; color: var(--danger-text); text-decoration: underline dotted; white-space: nowrap; }
.failed-link:focus-visible { outline: 1px solid var(--focus-ring, var(--accent)); }
</style>
