<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import StateGlyph from '@src/components/StateGlyph.vue';
import { reachText, residualTitle, ringingText, strongRinging, type ScanResidual } from './residual';
withDefaults(defineProps<{ residual?: ScanResidual | null; amplitude?: boolean }>(), { amplitude: true });
</script>
<template>
  <span class="residual">
    <span :class="{ loose: residual && !residual.settled, strong: residual && strongRinging(residual) }"
      title="Largest predicted path error in the window, ringing included">Ringing <b class="ringing">{{ residual ? ringingText(residual) : '—' }}</b></span>
    <span v-if="amplitude" :class="{ loose: residual && residual.reach < 1 }"
      title="Amplitude flown, of the amplitude asked">Amplitude <b class="reach">{{ residual ? reachText(residual.reach) : '—' }}</b></span>
    <StateGlyph :class="{ hidden: !residual || residual.clean }" state="warning" :size="12" :title="residual ? residualTitle(residual) : undefined" />
  </span>
</template>
<style scoped>
.residual { display:inline-flex; align-items:center; gap:.65em; white-space:nowrap; font-variant-numeric:tabular-nums; }
b { display:inline-block; font-weight:inherit; text-align:end; color:var(--text); }
.ringing { width:11ch; }
.reach { width:5ch; }
.loose b { color:var(--warn); }
.strong b { font-weight:700; }
.hidden { visibility:hidden; }
</style>
