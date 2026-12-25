<!-- The calibration run over the calibrate-rig session. -->
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useAppConfig } from "@lib/config";
import { connectorError } from "@lib/connector/types";
import { useSession, usePipeFrame } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { TARGET_CLEAR, TARGET_SHOW } from "@lib/target-display";
import { teleCanvasTargetOf } from "@lib/telecanvas";
import { usePendingWrites } from "@src/components/controller-session";
import { useTeleCanvas } from "@src/components/telecanvas/use-telecanvas";
import { calibrateRig, type RigFault } from "./contract";
import RigPanel from "./RigPanel.vue";

const config = await useAppConfig();
const session = useSession(calibrateRig, "calibrate-rig");
const { state, telemetry } = session;

const pipe = (role: "L" | "C" | "R") => usePipeFrame(() => (state.serials?.[role] ? nodeId.convert(state.serials[role]!) : null));
const frames = { L: pipe("L"), C: pipe("C"), R: pipe("R") };
const streams = computed(() => ({ L: frames.L.value, C: frames.C.value, R: frames.R.value }));

const { host, canvas, connector, showing, run: command, setPanel } = useTeleCanvas(config);
const display = computed(() => ({ target: teleCanvasTargetOf(config), host: host.value, canvas: canvas.value, connector: connector.value, showing: showing.value }));
const pendingWrites = usePendingWrites();

const placements = ref(0);
const refused = shallowRef<RigFault | null>(null);
const pending = ref<"start" | "stop" | "next" | "apply" | "revert" | "resend" | null>(null);
async function attempt(name: NonNullable<typeof pending.value>, call: () => Promise<unknown>) {
  refused.value = null;
  pending.value = name;
  try {
    await call();
  } catch (error) {
    const { code, message } = connectorError(error);
    // A run that ended without a result says so in its telemetry.
    if (name !== "start" || telemetry.run.lastFault?.code !== code) refused.value = { code, message };
  } finally {
    if (pending.value === name) pending.value = null;
  }
}
// A refusal is about the step that was pressed for.
watch(() => [telemetry.run.phase, telemetry.run.placement.index].join(), () => { refused.value = null; });
const start = () => attempt("start", () => session.call("start", placements.value ? { placements: placements.value } : {}, { expected: ["stopped"] }));
</script>

<template>
  <RigPanel v-model:placements="placements" :telemetry="telemetry" :streams="streams" :display="display" :refused="refused" :pending="pending" :pending-writes="pendingWrites"
    @start="start" @stop="attempt('stop', () => session.call('stop', undefined))" @next="attempt('next', () => session.call('nextPlacement', undefined))"
    @apply="attempt('apply', () => session.call('apply', undefined))" @revert="attempt('revert', () => session.call('revert', undefined))" @resend="attempt('resend', () => session.call('resend', undefined))"
    @panel="setPanel" @show-target="command(TARGET_SHOW)" @clear-target="command(TARGET_CLEAR)" />
</template>
