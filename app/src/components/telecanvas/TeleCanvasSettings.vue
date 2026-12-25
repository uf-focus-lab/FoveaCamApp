<!-- The TeleCanvas choice bound to the config document, and its display's state while this window is open. -->
<script setup lang="ts">
import { computed } from "vue";
import { useAppConfig } from "@lib/config";
import { teleCanvasTargetOf } from "@lib/telecanvas";
import CanvasReadout from "./CanvasReadout.vue";
import { useTeleCanvas } from "./use-telecanvas";

const openConnector = () => window.foveaBridge.openConnectorWindow();
const config = await useAppConfig();
const target = computed(() => teleCanvasTargetOf(config));
const { host, canvas, connector, showing, showTarget, setPanel, choose } = useTeleCanvas(config);
</script>

<template>
  <CanvasReadout :target="target" :host="host" :canvas="canvas" :connector="connector" :showing="showing"
    @choose="choose" @connector="openConnector" @panel="setPanel" @show-target="showTarget(true)" @clear-target="showTarget(false)" />
</template>
