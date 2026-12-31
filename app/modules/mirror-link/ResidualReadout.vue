<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import StateGlyph from '@src/components/StateGlyph.vue';
import { reachText, residualTitle, ringingText, strongRinging, type ScanResidual } from './residual';
withDefaults(defineProps<{ residual?: ScanResidual | null; amplitude?: boolean; /** Keep a place for the exposed part of the sweep. */ span?: boolean; /** The scan still follows an edit. */ settling?: boolean; /** The error counts the calibration's spread too. */ spread?: boolean }>(), { amplitude: true });
</script>
<template>
  <span class="residual" :class="{ settling: settling && residual }">
    <span :class="{ loose: residual && !residual.settled, strong: residual && strongRinging(residual) }"
      :title="`Largest predicted path error in the window, ringing${spread ? ' and calibration spread' : ''} included`">Ringing <b class="ringing">{{ residual ? ringingText(residual) : '—' }}</b></span>
    <span v-if="amplitude" :class="{ loose: residual && residual.reach < 1 }"
      title="Amplitude flown, of the amplitude asked">Amp <b class="reach">{{ residual ? reachText(residual.reach) : '—' }}</b></span>
    <span v-if="span" title="Exposed part of the sweep asked">Span <b class="reach">{{ residual?.span != null ? reachText(residual.span) : '—' }}</b></span>
    <StateGlyph v-if="settling && residual" state="pending" :size="12" :title="`Settling · ${residualTitle(residual)}`" />
    <StateGlyph v-else :class="{ hidden: !residual || residual.clean }" state="warning" :size="12" :title="residual ? residualTitle(residual) : undefined" />
  </span>
</template>
<style scoped>
.residual { display:inline-flex; align-items:center; gap:var(--sp-8); white-space:nowrap; font-variant-numeric:tabular-nums; }
b { display:inline-block; font-weight:inherit; color:var(--text); }
.ringing { width:10ch; }
.reach { width:4ch; }
.loose b { color:var(--warn); }
.strong b { font-weight: var(--fw-strong); }
.settling b { color:inherit; }
.hidden { visibility:hidden; }
</style>
