<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { angleDisplayDigits, convertAngle, isAngleUnit, otherAngleUnit, parseDecimal, type AngleUnit } from './angle-units';
import { arrowDelta, clamp, round, wrap } from './precision';
import UiFieldUnit from './UiFieldUnit.vue';
import UiFieldValidation from './UiFieldValidation.vue';

const props = defineProps<{
  modelValue: number;
  id?: string;
  initialDraft?: string;
  label: string;
  min: number;
  /** Without it any number from `min` up is taken. */
  max?: number;
  /** Without them a number is kept and shown as it was typed. */
  digits?: number;
  /** Without it the arrow keys do nothing. */
  step?: number;
  wrap?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  showOutOfRange?: boolean;
  variant?: 'default' | 'invisible';
  swappableUnit?: boolean;
  boundsUnit?: AngleUnit;
  /** Emit every valid keystroke, so the model never lags what the field shows. */
  live?: boolean;
  /** Commit an out-of-range number as the nearest bound instead of refusing it. */
  bounded?: boolean;
  /** The value an empty field stands for, shown as `placeholder`. */
  emptyValue?: number;
  placeholder?: string;
}>();
const unit = defineModel<string>('unit');
const emit = defineEmits<{ 'update:modelValue': [number] }>();
const uid = useId();
const draft = ref(props.initialDraft ?? '');
const error = ref('');
const initialUnit = unit.value;
const editingDisabled = computed(() => props.disabled || props.readonly);
const sourceUnit = computed(() => props.boundsUnit ?? (props.swappableUnit ? initialUnit : undefined));

function inDisplayUnit(value: number) {
  const source = sourceUnit.value;
  const target = unit.value;
  return isAngleUnit(source) && isAngleUnit(target) ? convertAngle(value, source, target) : value;
}

function inSourceUnit(value: number) {
  const source = sourceUnit.value;
  const target = unit.value;
  return isAngleUnit(source) && isAngleUnit(target) ? convertAngle(value, target, source) : value;
}

const topMax = computed(() => props.max ?? Infinity);
const rounded = (value: number) => props.digits === undefined ? value : round(value, props.digits);
const fixed = (value: number, digits?: number) => digits === undefined ? String(value) : value.toFixed(digits);

const min = computed(() => inDisplayUnit(props.min));
const sourceMax = computed(() => props.wrap && props.digits !== undefined
  ? (Math.ceil(topMax.value * 10 ** props.digits) - 1) / 10 ** props.digits
  : topMax.value);
const displayMax = computed(() => inDisplayUnit(sourceMax.value));
const displayDigits = computed(() => {
  const source = sourceUnit.value;
  const target = unit.value;
  return props.digits !== undefined && isAngleUnit(source) && isAngleUnit(target) ? angleDisplayDigits(props.digits, source, target) : props.digits;
});
const valueLength = computed(() => {
  const bounds = [props.min, topMax.value].filter(Number.isFinite);
  const source = sourceUnit.value;
  const lengths = bounds.map(value => fixed(value, props.digits).length);
  if (props.swappableUnit && props.digits !== undefined && isAngleUnit(source)) {
    const target = otherAngleUnit(source);
    const digits = angleDisplayDigits(props.digits, source, target);
    lengths.push(...bounds.map(value => convertAngle(value, source, target).toFixed(digits).length));
  }
  return Math.max(...lengths);
});
const valueCapacity = computed(() => `${Math.max(7, valueLength.value)}ch`);
/** What the field must have room for: any value in its bounds, and the unit. */
const chars = computed(() => Math.max(valueLength.value, props.placeholder?.length ?? 0) + (unit.value ? unit.value.length : 0));

function format(value: number) {
  return value === props.emptyValue ? '' : numeral(value);
}

function numeral(value: number) {
  return fixed(clamp(value, min.value, displayMax.value), displayDigits.value);
}

const displayedModel = computed(() => props.showOutOfRange
  ? fixed(props.modelValue, displayDigits.value) : format(props.modelValue));
const isEdited = computed(() => draft.value !== displayedModel.value);
const valueText = computed(() => !displayedModel.value ? props.placeholder : unit.value ? `${displayedModel.value} ${unit.value}` : displayedModel.value);

function restore() {
  draft.value = displayedModel.value;
  error.value = '';
}

function validate(next: number | undefined) {
  if (next === undefined) return 'Enter a number.';
  const converted = isAngleUnit(sourceUnit.value) && isAngleUnit(unit.value) && sourceUnit.value !== unit.value;
  const lower = converted ? Math.min(min.value, Number(numeral(min.value))) : min.value;
  const upper = converted ? Math.max(displayMax.value, Number(numeral(displayMax.value))) : displayMax.value;
  if (next < lower || next > upper) {
    const suffix = unit.value ? ` ${unit.value}` : '';
    return displayMax.value === Infinity ? `Use ${numeral(min.value)}${suffix} or more.` : `Use ${numeral(min.value)}–${numeral(displayMax.value)}${suffix}.`;
  }
  return '';
}

if (props.initialDraft === undefined) restore();
else error.value = validate(parseDecimal(draft.value));
let echo: number | undefined;
watch([() => props.modelValue, unit, min, displayMax, displayDigits], () => {
  const own = echo !== undefined && props.modelValue === echo;
  echo = undefined;
  if (!own) restore();
});
watch(() => props.disabled, disabled => { if (disabled) restore(); });

function input() {
  error.value = '';
  if (!props.live || editingDisabled.value) return;
  const next = parseDecimal(draft.value);
  if (next === undefined || validate(next)) return;
  const value = inDisplayUnit(clamp(rounded(inSourceUnit(next)), props.min, sourceMax.value));
  // A draft finer than `digits` shows what the model took, so the field never shows a value it did not emit.
  if (Number(format(value)) !== next) draft.value = format(value);
  if (value === props.modelValue) return;
  echo = value;
  emit('update:modelValue', value);
}

function parsedEdit() {
  const next = parseDecimal(draft.value);
  error.value = validate(next);
  return error.value ? undefined : next;
}

function commit() {
  if (editingDisabled.value || !isEdited.value) return;
  if (props.emptyValue !== undefined && !draft.value.trim()) return accept(props.emptyValue);
  if (props.bounded) {
    const wanted = parseDecimal(draft.value);
    return wanted === undefined ? restore() : update(inSourceUnit(wanted));
  }
  const next = parsedEdit();
  if (next !== undefined) update(inSourceUnit(next));
}

function update(next: number) {
  const bounded = props.wrap && props.digits !== undefined
    ? wrap(round(next, props.digits), props.min, round(sourceMax.value + 10 ** -props.digits, props.digits))
    : clamp(next, props.min, topMax.value);
  accept(inDisplayUnit(clamp(rounded(bounded), props.min, sourceMax.value)));
}

function accept(value: number) {
  draft.value = format(value);
  error.value = '';
  emit('update:modelValue', value);
}

function swapUnit() {
  const source = unit.value;
  if (editingDisabled.value || !isAngleUnit(source)) return;
  const value = isEdited.value ? parsedEdit() : props.modelValue;
  if (value === undefined) return;
  const nextUnit = otherAngleUnit(source);
  const next = convertAngle(value, source, nextUnit);
  if (!Number.isFinite(next)) return;
  unit.value = nextUnit;
  emit('update:modelValue', next);
}

function keydown(event: KeyboardEvent) {
  if (editingDisabled.value) return;
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    if (props.step === undefined) return;
    const delta = arrowDelta(event, props.step, props.digits === undefined ? props.step : 10 ** -props.digits)!;
    const value = isEdited.value ? parseDecimal(draft.value) : undefined;
    const base = value !== undefined && !validate(value) ? value : props.modelValue;
    event.preventDefault();
    update(rounded(inSourceUnit(base)) + delta);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    commit();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    restore();
  }
}
</script>

<template>
  <div class="number ui-number" :data-variant="variant" :data-invalid="!!error" :data-disabled="disabled" :data-readonly="readonly"
    :style="{ '--ui-number-chars': chars, '--ui-field-value-capacity': variant === 'invisible' ? valueCapacity : undefined }">
    <div class="well">
      <UiFieldValidation :id="uid" :message="error" :invalid="Boolean(error)" />
      <input
        :id="id"
        v-model="draft"
        type="text"
        role="spinbutton"
        inputmode="decimal"
        :placeholder="placeholder"
        autocomplete="off"
        spellcheck="false"
        :aria-label="label"
        :aria-valuenow="modelValue"
        :aria-valuemin="min"
        :aria-valuemax="displayMax === Infinity ? undefined : displayMax"
        :aria-valuetext="valueText"
        :aria-invalid="!!error"
        :aria-describedby="error ? uid : undefined"
        :disabled="disabled"
        :readonly="readonly"
        @input="input"
        @blur="commit"
        @keydown="keydown"
      />
      <UiFieldUnit :unit="unit" :swappable="swappableUnit" :unavailable="editingDisabled" @swap="swapUnit" />
    </div>
  </div>
</template>

<style scoped>
/* `--ui-number-width` holds every value of its range; a row takes it, another parent may. */
.number {
  --ui-number-width: max(var(--w-number), var(--ui-number-chars) * 1ch + 2 * var(--sp-6) + 2 * var(--sp-4) + 14px); /* the mark and the borders */
  min-width: 0;
  max-inline-size: var(--w-slider);
  position: relative;
}
.well {
  display: flex;
  box-sizing: border-box;
  align-items: center;
  gap: var(--sp-4);
  height: var(--ui-control-height);
  line-height: var(--ui-control-line-height);
  padding: 0 var(--sp-6);
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius);
  background: var(--ui-bg);
}
.well:focus-within { outline: 2px solid var(--ui-focus); outline-offset: 0; }
.number[data-disabled='true'] { opacity: .55; }
.number[data-readonly='true'] .well { color: var(--ui-muted); }
.number[data-variant='invisible'] { width: fit-content; max-width: 100%; }
.number[data-variant='invisible'] .well { border-color: transparent; background: transparent; }
.number[data-invalid='true'] .well { border-color: var(--ui-danger); }
.number[data-variant='invisible'] input { width: var(--ui-field-input-width, var(--ui-field-value-capacity)); min-width: 0; }
input {
  min-width: 0;
  width: 100%;
  appearance: none;
  background: transparent;
  border: 0;
  padding: 0;
  color: inherit;
  font: inherit;
  font-variant-numeric: tabular-nums;
  text-align: right;
}
input:focus-visible { outline: none; }
input::placeholder { color: var(--ui-muted); opacity: 1; }
</style>
