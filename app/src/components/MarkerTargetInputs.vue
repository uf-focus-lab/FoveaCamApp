<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import ConfigEntry from "./ConfigEntry.vue";
import type { Session } from "@lib/orchestrator/client";

type Role = "L" | "C" | "R";

const props = defineProps<{ session: Session<any>; role: Role; detected?: boolean }>();

function setTargetId(e: Event): void {
  const id = Number((e.target as HTMLInputElement).value);
  void props.session.call("setTargetId", { role: props.role, id });
}
</script>

<template>
  <ConfigEntry class="marker-target" title="Marker ID to track">
    <span>{{ detected ? "✓" : "✗" }} Marker</span>
    <input
      type="number"
      step="1"
      :value="session.state.targetId[role]"
      @change="setTargetId"
    />
  </ConfigEntry>
</template>

<style scoped>
.marker-target { inline-size: 100%; }
.marker-target input { flex: 0 1 8ch; min-inline-size: 0; }
</style>
