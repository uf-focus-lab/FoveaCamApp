<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Which camera: its letter in its colour, bare beside words and numbers, boxed where it stands for the camera itself. -->
<script setup lang="ts">
import { ROLE, THEME, type Role } from "@lib/camera-config";

defineProps<{
  /** None for a camera without a role. */
  role?: Role;
  boxed?: boolean;
  /** Filled with the colour: over a picture. */
  solid?: boolean;
}>();
</script>

<template>
  <b class="camera-mark" :class="{ boxed: boxed || solid, solid }" :style="{ '--mark': role ? THEME[role] : 'var(--text-faint)' }"
    :title="role ? ROLE[role] : 'Camera without a role'">{{ role ?? "–" }}</b>
</template>

<style scoped>
.camera-mark { flex: none; color: var(--mark); font-family: var(--font-mono); font-size: var(--fs-label); font-weight: var(--fw-strong); line-height: var(--h-table-row); text-align: center; user-select: none; }
.boxed { display: inline-block; box-sizing: border-box; min-inline-size: 18px; padding: 0 var(--sp-4); border: 1.5px solid var(--mark); border-radius: var(--radius); }
.solid { background: var(--mark); color: var(--bg-canvas); }
</style>
