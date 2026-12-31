<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import StateGlyph from "@src/components/StateGlyph.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import type { Status } from "@src/ui/status";
import { STEPS, type StepId, type StepState } from "./procedure";

const props = defineProps<{
  steps: Record<StepId, StepState>;
  step: StepId | null;
  viewing: StepId | null;
  busy: boolean;
  /** Each settled step's verdict, as its tooltip. */
  verdicts: Partial<Record<StepId, string>>;
  /** Passed steps that confirmed nothing: marked with a question, not a tick. */
  unconfirmed?: StepId[];
  sim: boolean;
  /** No run holds the rig: the states are the last run's, and Start begins at Aim. */
  stale?: boolean;
  /** Passed steps that leave choices open, with how many. */
  decide?: Partial<Record<StepId, number>>;
}>();
const emit = defineEmits<{ view: [StepId] }>();

const names: Record<StepId, string> = { aim: "Aim", pattern: "Pattern", axes: "Axes", scan: "Scan", fit: "Fit", verify: "Verify" };
const glyph = (id: StepId): Status => {
  const state = props.steps[id];
  if (state === "passed") return "ok";
  if (state === "failed") return "fault";
  return state === "active" ? "pending" : "idle";
};
const viewable = (id: StepId) => props.steps[id] !== "locked";
const title = (id: StepId, i: number) => {
  const state = props.steps[id];
  if (state === "locked") return i ? `Unlocks after ${names[STEPS[i - 1]]} passes` : "Unlocks after Start";
  if (state === "active") return props.busy && id === props.step ? names[id] + " · running" : names[id] + " · waiting";
  const open = props.decide?.[id];
  if (state === "passed" && open) return `${names[id]} · ${open} to decide · Keep or Replace below` + (props.stale ? " · last run" : "");
  return names[id] + " · " + (props.verdicts[id] ?? (state === "passed" ? "passed" : "failed")) + (props.stale ? " · last run" : "");
};
</script>

<template>
  <ol class="rail" :class="{ sim, stale }" aria-label="Calibration steps">
    <li v-for="(id, i) in STEPS" :key="id">
      <button type="button" :class="[steps[id], { decide: steps[id] === 'passed' && !!decide?.[id], unconfirmed: unconfirmed?.includes(id), viewing: viewing === id, current: step === id && viewing !== id }]" :disabled="!viewable(id)" :title="title(id, i)"
        :aria-current="step === id ? 'step' : undefined" :aria-pressed="viewing === id" @click="emit('view', id)">
        <span class="index">{{ i + 1 }}</span>
        <span class="glyph"><UiIcon v-if="steps[id] === 'locked'" class="lock" name="lock" :size="12" />
        <span v-else-if="steps[id] === 'passed' && decide?.[id]" class="open-choices">⇄{{ decide[id] }}</span>
        <span v-else-if="steps[id] === 'passed' && unconfirmed?.includes(id)" class="question">?</span>
        <StateGlyph v-else-if="steps[id] !== 'active' || (busy && id === step)" :state="glyph(id)" :size="12" />
        <span v-else class="dot" /></span>
        <span class="name">{{ names[id] }}</span>
      </button>
    </li>
    <li v-if="sim" class="sim-mark" title="Simulated rig · nothing is saved">
      <StateGlyph state="warning" :size="12" /><span>SIM</span>
    </li>
  </ol>
</template>

<style scoped>
.rail { display: flex; align-items: center; margin: 0; padding: 0; list-style: none; border: 1px solid transparent; border-radius: var(--radius); }
.rail.sim { border-color: var(--warn); background: color-mix(in srgb, var(--warn) 8%, transparent); }
li { display: flex; align-items: center; }
li:not(:first-child, .sim-mark)::before { content: "›"; color: var(--text-faint); }
button { display: flex; align-items: center; gap: var(--sp-4); block-size: var(--h-control); padding: 0 var(--sp-6); border: 0; border-radius: var(--radius);
  background: none; color: var(--text-muted); font: var(--fs-body) var(--font-mono); cursor: pointer;
  box-shadow: inset 0 -2px 0 transparent; }
button:not(:disabled):hover { background: var(--tint-3); }
button:disabled { cursor: default; }
button.active { color: var(--text-strong); box-shadow: inset 0 -2px 0 var(--accent-bright); }
button.passed { color: var(--text); box-shadow: inset 0 -2px 0 var(--ok); }
button.passed.unconfirmed { box-shadow: inset 0 -2px 0 var(--text-muted); }
button.passed.decide { box-shadow: inset 0 -2px 0 var(--decide); }
/* As wide as "⇄2", whatever it holds. */
.glyph { display: inline-grid; place-items: center; min-inline-size: 2ch; }
button.viewing .open-choices { color: color-mix(in srgb, var(--decide) 70%, var(--text)); }
.open-choices { color: var(--decide); font-weight: var(--fw-strong); flex: none; }
button.failed { color: var(--danger-text); box-shadow: inset 0 -2px 0 var(--danger); }
button.viewing { background: var(--tint-2); }
button.viewing .name { color: var(--text); }
button.viewing::before { content: ""; position: absolute; inset: 0 0 auto; block-size: 2px; background: var(--text); border-radius: var(--radius) var(--radius) 0 0; }
button { position: relative; }
button.current::after { content: ""; position: absolute; inset: auto var(--sp-6) var(--sp-2); block-size: 1px; background: var(--accent-bright); }
.index { font-variant-numeric: tabular-nums; }
.question { inline-size: 12px; text-align: center; font-weight: var(--fw-strong); color: var(--text-muted); flex: none; }
.dot { inline-size: 7px; block-size: 7px; margin: 0 var(--sp-2); border-radius: 50%; background: var(--accent-bright); flex: none; }
.sim-mark { display: flex; align-items: center; gap: var(--sp-4); padding: 0 var(--sp-6); color: var(--warn); font: var(--fw-strong) var(--fs-label) var(--font-mono); }
.hidden { visibility: hidden; }
.stale button { opacity: .55; }
.stale button.passed, .stale button.failed { box-shadow: inset 0 -2px 0 var(--text-faint); }
</style>
