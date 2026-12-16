<script setup lang="ts">
import { ref } from 'vue';
import UiPosView from '../../../../app/src/ui/UiPosView.vue';
import UiToggle from '../../../../app/src/ui/UiToggle.vue';

const steer = ref({ x: 43, y: -64 });
const reconnect = ref({ x: -67, y: 54 });
const available = ref(false);
const scan = { x: -53, y: 38 };
</script>

<template>
  <div class="position-specimens">
    <div class="position-examples">
      <section class="position-example">
        <header><h3>Manual steering</h3></header>
        <UiPosView label="Manual mirror steering" :pos="steer" tone="left" interactive @move="steer = $event" />
      </section>
      <section class="position-example">
        <header><h3>Scan preview</h3></header>
        <UiPosView label="Read-only scan preview" :pos="scan" tone="right">
          <ellipse :cx="scan.x" :cy="scan.y" rx="90" ry="57" fill="none" stroke="var(--ui-success)"
            stroke-opacity=".7" stroke-width="1.25" vector-effect="non-scaling-stroke" />
        </UiPosView>
      </section>
      <section class="position-example">
        <header><h3>Connected</h3><UiToggle v-model="available" label="Connect sample device" /></header>
        <UiPosView label="Sample mirror steering" :pos="reconnect" tone="right" interactive :disabled="!available"
          @move="reconnect = $event" />
      </section>
    </div>
  </div>
</template>

<style scoped>
.position-specimens { container-type: inline-size; }
.position-examples { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.position-example { min-width: 0; }
.position-example header { display: flex; align-items: center; justify-content: space-between; gap: 4px; min-height: 28px; }
.position-example h3 {
  margin: 0;
  border: 0;
  padding: 0;
  color: var(--ui-text);
  font: 550 11px/1.2 system-ui, sans-serif;
  letter-spacing: normal;
}
@container (max-width: 420px) {
  .position-examples { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
