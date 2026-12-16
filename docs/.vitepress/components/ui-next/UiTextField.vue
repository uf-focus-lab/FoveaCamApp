<script setup lang="ts">
import { computed, useAttrs, useId } from 'vue';
import { convertAngle, isAngleUnit, otherAngleUnit, parseDecimal } from '../../../../app/src/ui/angle-units';
import UiFieldUnit from '../../../../app/src/ui/UiFieldUnit.vue';
import UiFieldValidation from '../../../../app/src/ui/UiFieldValidation.vue';

defineOptions({ inheritAttrs: false });
const model = defineModel<string>({ required: true });
const unit = defineModel<string>('unit');
const props = defineProps<{
  disabled?: boolean;
  readonly?: boolean;
  invalid?: boolean;
  validationMessage?: string;
  variant?: 'default' | 'invisible';
  swappableUnit?: boolean;
}>();
const attrs = useAttrs();
const validationId = useId();
const isInvalid = computed(() => Boolean(props.invalid || props.validationMessage));

function description() {
  return [attrs['aria-describedby'], props.validationMessage ? validationId : undefined].filter(Boolean).join(' ') || undefined;
}

const numericValue = computed(() => parseDecimal(model.value));

function swapUnit() {
  if (props.disabled || props.readonly || isInvalid.value || !isAngleUnit(unit.value)) return;
  const value = numericValue.value;
  if (value === undefined) return;
  const nextUnit = otherAngleUnit(unit.value);
  const next = convertAngle(value, unit.value, nextUnit);
  if (!Number.isFinite(next)) return;
  unit.value = nextUnit;
  model.value = String(next);
}
</script>

<template>
  <div class="ui-textfield" :class="$attrs.class" :style="$attrs.style"
    :data-variant="variant" :data-readonly="readonly" :data-invalid="isInvalid">
    <input v-bind="{ ...$attrs, class: undefined, style: undefined }"
      v-model="model" type="text" :disabled="disabled" :readonly="readonly"
      :aria-invalid="isInvalid || undefined" :aria-describedby="description()">
    <UiFieldValidation v-if="validationMessage !== undefined" :id="validationId" :message="validationMessage"
      :invalid="isInvalid" />
    <UiFieldUnit :unit="unit" :swappable="swappableUnit"
      :unavailable="disabled || readonly || isInvalid || numericValue === undefined" @swap="swapUnit" />
  </div>
</template>

<style scoped>
.ui-textfield {
  position: relative;
  display: inline-flex;
  box-sizing: border-box;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: var(--ui-control-height);
  line-height: var(--ui-control-line-height);
  padding-inline: 7px;
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius);
  background: var(--ui-bg);
}
.ui-textfield[data-readonly='true'] {
  background: transparent;
  color: var(--ui-muted);
  border-color: var(--ui-divider);
}
.ui-textfield[data-variant='invisible'] {
  width: fit-content;
  border-color: transparent;
  background: transparent;
}
.ui-textfield[data-invalid='true'] { border-color: var(--ui-danger); }
.ui-textfield:focus-within { outline: 2px solid var(--ui-focus); outline-offset: 1px; }
.ui-textfield input { flex: 1 1 auto; min-width: 0; width: 100%; appearance: none; }
.ui-textfield[data-variant='invisible'] input { width: var(--ui-field-input-width, 22ch); }
.ui-textfield input:focus-visible { outline: none; }
</style>
