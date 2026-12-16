<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { effectScope, ref, watch } from "vue";
import { useSession, usePipeFrame } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import "@src/ui/native-controls.css";
import Recording from "@src/record";
import RollingPanel from "./RollingPanel.vue";
import { multiFovea } from "./contract";
import { rigTargets } from "./planner/defaults";

const session = useSession(multiFovea, "multi-fovea");
const { state, telemetry } = session;
const targets = ref(rigTargets(2_000, telemetry.rollingScanDefaults));
const center = usePipeFrame(() =>
  state.undistortPipe ?? (state.serials.C ? nodeId.convert(state.serials.C) : null),
);

watch(() => telemetry.rolling.phase, (phase, _, cleanup) => {
  if (phase !== "running") return;
  const scope = effectScope();
  cleanup(() => scope.stop());
  scope.run(() => new Recording(session, "multi-fovea"));
}, { immediate: true });
</script>

<template>
  <RollingPanel v-model="targets" :session="session" :center="center" />
</template>
