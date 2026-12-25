<!-- The TeleCanvas choice bound to the config document, and its display's state while this window is open. -->
<script setup lang="ts">
import { computed } from "vue";
import { useAppConfig } from "@lib/config";
import { TARGET_CLEAR, TARGET_SHOW } from "@lib/target-display";
import { teleCanvasTargetOf } from "@lib/telecanvas";
import CanvasReadout from "./CanvasReadout.vue";
import { useTeleCanvas } from "./use-telecanvas";

const config = await useAppConfig();
const target = computed(() => teleCanvasTargetOf(config));
const { host, canvas, connector, showing, run, setPanel, listen, choose } = useTeleCanvas(config);
</script>

<template>
  <CanvasReadout :target="target" :host="host" :canvas="canvas" :connector="connector" :showing="showing"
    @choose="choose" @listen="listen" @panel="setPanel" @show-target="run(TARGET_SHOW)" @clear-target="run(TARGET_CLEAR)" />
</template>
