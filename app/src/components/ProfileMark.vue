<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- The granted mirror profile: filled = lifted, warn ring = baseline after a
     refused lift, faint ring = baseline not requested or unknown. -->
<script setup lang="ts">
import { computed } from "vue";
import type { ControllerGrant } from "@lib/orchestrator/contracts";
import { profileMark, profileMarkTitle } from "./controller-status";

const props = defineProps<{ grant: ControllerGrant | null }>();
const state = computed(() => profileMark(props.grant));
</script>

<template>
  <span class="profile-mark" :class="state" :title="profileMarkTitle(grant)" role="img"
    :aria-label="profileMarkTitle(grant)"></span>
</template>

<style scoped>
.profile-mark {
  display: inline-block;
  flex: none;
  inline-size: var(--profile-mark-size, 8px);
  block-size: var(--profile-mark-size, 8px);
  border-radius: 50%;
  box-sizing: border-box;
  border: 1.5px solid var(--text-faint);
}
.lifted { background: var(--accent-bright); border-color: var(--accent-bright); }
.refused { border-color: var(--warn); }
</style>
