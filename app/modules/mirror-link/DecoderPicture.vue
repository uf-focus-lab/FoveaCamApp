<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- What an eye's decoder reads: its cells, its ring or the spread of a point. As high as its place. -->
<script setup lang="ts">
import { ROLE, THEME } from "@lib/camera-config";
import type { CheckerReadout } from "@lib/checker-decoder";
import type { DecoderCellId } from "@lib/decoder-inspection";
import type { FramePayload } from "@lib/orchestrator/protocol";
import type { RingReadout } from "@lib/ring-code";
import type { DecoderKind } from "./contract";
import { CHECKER_PSF_ASPECT } from "./CheckerIntensityPanel.vue";
import DecoderPsfPanel from "./DecoderPsfPanel.vue";
import DecoderView from "./DecoderView.vue";
import RingHistogram from "./RingHistogram.vue";

defineProps<{
  eye: "L" | "R";
  kind: DecoderKind | null;
  /** The ring's view chosen, or null for its cells. */
  stage: "polar" | "binary" | "segments" | null;
  payload: FramePayload | null | undefined;
  readout: RingReadout | null;
  scanning: boolean;
  previewInverted: boolean;
  checker: CheckerReadout | null;
  hovered: DecoderCellId | null;
  requestId: number;
  emptyReason?: string;
}>();
const emit = defineEmits<{ hover: [cell: DecoderCellId | null]; inspect: [cell: DecoderCellId | null, event: MouseEvent] }>();
</script>

<template>
  <div v-if="kind" class="decoder-picture">
    <RingHistogram v-if="kind === 'pixels' && stage" :title="ROLE[eye]" :color="THEME[eye]" :stage="stage" :payload="payload"
      :readout="readout" :scanning="scanning" />
    <DecoderView v-else-if="kind === 'pixels'" fill :readout="readout" :scanning="scanning" :preview-inverted="previewInverted"
      @hover="emit('hover', $event)" @inspect="(cell, event) => emit('inspect', cell, event)" />
    <div v-else class="psf" :style="{ aspectRatio: CHECKER_PSF_ASPECT }">
      <DecoderPsfPanel :readout="checker" :hovered="hovered" :request-id="requestId" :empty-reason="emptyReason" />
    </div>
  </div>
</template>

<style scoped>
.decoder-picture { flex: 1; min-inline-size: 0; min-block-size: 0; }
.psf { block-size: 100%; max-inline-size: 100%; margin-inline: auto; }
</style>
