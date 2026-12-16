<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { CheckerReadout } from "@lib/checker-decoder";
import type { DecoderCellId } from "@lib/decoder-inspection";
import { samePsfSelection, type DecoderPsf } from "@lib/decoder-psf";
import CheckerIntensityPanel from "./CheckerIntensityPanel.vue";

const props = defineProps<{
  readout: CheckerReadout | null;
  hovered: DecoderCellId | null;
  requestId: number;
  emptyReason?: string;
}>();
const sample = computed<DecoderPsf | undefined>(previous => {
  const current = props.readout?.ok ? props.readout.psf : undefined;
  if (!props.hovered || !current || current.requestId !== props.requestId ||
      !samePsfSelection(current.selectedCell, props.hovered)) return undefined;
  if (previous && previous.requestId === current.requestId && current.seq === previous.seq && current.seqExact === previous.seqExact &&
      samePsfSelection(previous.selectedCell, current.selectedCell)) return previous;
  return current;
});
const label = computed(() => props.hovered ? `Cell ${props.hovered.row}, ${props.hovered.column}` : undefined);
</script>

<template>
  <CheckerIntensityPanel :tile="sample?.tile" :label="label"
    :title="sample ? `Decoder frame ${sample.seqExact ?? sample.seq}` : undefined"
    :empty-heading="readout?.ok ? (hovered ? 'PSF unavailable' : 'Hover a cell') : undefined" :empty-reason="emptyReason" />
</template>
