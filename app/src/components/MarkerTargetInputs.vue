<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import UiNumberField from "@src/ui/UiNumberField.vue";
import "@src/ui/native-controls.css";
import StateGlyph from "./StateGlyph.vue";
import UiRow from "@src/ui/UiRow.vue";
import type { Session } from "@lib/orchestrator/client";

type Role = "L" | "C" | "R";

const props = defineProps<{ session: Session<any>; role: Role; detected?: boolean }>();

function setTargetId(id: number): void {
  void props.session.patch({ [`targetId.${props.role}`]: id });
}
</script>

<template>
  <UiRow class="ui-controls native-controls" label="Marker" title="Marker ID to track">
    <template #mark><StateGlyph :state="detected ? 'ok' : 'fault'" :title="detected ? 'Marker found' : 'Marker not found'" /></template>
    <UiNumberField :label="`${role} marker ID`" :model-value="session.state.targetId[role]"
      :min="0" :max="999" :step="1" :digits="0" @update:model-value="setTargetId" />
  </UiRow>
</template>
