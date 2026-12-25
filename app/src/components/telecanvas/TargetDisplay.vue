<!-- The readout of the calibration target's display, live from the connector. -->
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { TargetDescription } from "@lib/target-display";
import { useConnectorState } from "@src/connector/use-connector";
import TargetReadout from "./TargetReadout.vue";
import { targetKey, targetPeer } from "./target-readout";

const bridge = window.foveaBridge;
const connector = useConnectorState();
const target = shallowRef<TargetDescription | null>(null);
const failure = ref<string | null>(null);
const key = computed(() => targetKey(targetPeer(connector.value)));

/** One call at a time; what changed meanwhile is asked again. */
let asking = false;
async function ask() {
  if (asking) return;
  asking = true;
  let asked: string;
  do {
    asked = key.value;
    let next: TargetDescription | null = null, fault: string | null = null;
    if (asked) try {
      next = await bridge.invokeConnectorCommand("target.describe") as TargetDescription;
    } catch (error) {
      fault = (error as Error).message;
    }
    if (asked === key.value) [target.value, failure.value] = [next, fault];
  } while (asked !== key.value);
  asking = false;
}
watch(key, ask, { immediate: true });

const listen = () => void bridge.applyConnectorSettings({ enabled: true }).then(state => { connector.value = state; }).catch(() => {});
</script>

<template>
  <TargetReadout :connector="connector" :target="target" :failure="failure" @listen="listen" />
</template>
