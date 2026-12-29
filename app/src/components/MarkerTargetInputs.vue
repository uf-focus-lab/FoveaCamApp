<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import UiNumberField from "@src/ui/UiNumberField.vue";
import "@src/ui/native-controls.css";
import StateGlyph from "./StateGlyph.vue";
import ConfigEntry from "./ConfigEntry.vue";
import type { Session } from "@lib/orchestrator/client";

type Role = "L" | "C" | "R";

const props = defineProps<{ session: Session<any>; role: Role; detected?: boolean }>();

function setTargetId(id: number): void {
  void props.session.patch({ [`targetId.${props.role}`]: id });
}
</script>

<template>
  <ConfigEntry class="marker-target ui-controls native-controls" title="Marker ID to track">
    <span class="found"><StateGlyph :state="detected ? 'ok' : 'fault'" :title="detected ? 'Marker found' : 'Marker not found'" /> Marker</span>
    <UiNumberField class="id" :label="`${role} marker ID`" :model-value="session.state.targetId[role]"
      :min="0" :max="999" :step="1" :digits="0" @update:model-value="setTargetId" />
  </ConfigEntry>
</template>

<style scoped>
.marker-target { inline-size: 100%; }
.found { display: inline-flex; align-items: center; gap: .6ch; }
.id { inline-size: 9ch; }
</style>
