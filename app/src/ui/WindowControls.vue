<script setup lang="ts">
defineProps<{ title: string; maximized: boolean; maximizeDisabled?: boolean }>();

defineEmits<{ close: []; minimize: []; maximize: [] }>();
</script>

<template>
  <div class="traffic-lights">
    <button type="button" class="close" :aria-label="'Close ' + title"
      title="Close" @click="$emit('close')">×</button>
    <button type="button" class="minimize" :aria-label="'Minimize ' + title"
      title="Minimize" @click="$emit('minimize')">−</button>
    <button type="button" class="maximize" :disabled="maximizeDisabled" :aria-label="(maximized ? 'Restore ' : 'Maximize ') + title"
      :title="maximized ? 'Restore' : 'Maximize'" @click="$emit('maximize')">{{ maximized ? '↙' : '↗' }}</button>
  </div>
</template>

<style scoped>
.traffic-lights { display: flex; gap: 7px; padding: 0 6px 0 11px; }
.traffic-lights button {
  width: 13px;
  height: 13px;
  border: 1px solid #0003;
  border-radius: 50%;
  display: grid;
  place-items: center;
  padding: 0;
  color: transparent;
  font: bold 11px/1 system-ui, sans-serif;
  cursor: pointer;
}
.traffic-lights:hover button, .traffic-lights button:focus-visible { color: #322328; }
.close { background: #ff6058; }
.minimize { background: #febc2e; }
.maximize { background: #28c840; }
.traffic-lights .maximize:disabled { background: #575759; cursor: default; }
</style>
