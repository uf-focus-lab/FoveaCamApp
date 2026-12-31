<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- The title bar's controller: connection and output by shape and colour, the granted profile and safe
     mode as corner marks, what they mean in the tooltip. A press opens its state and the connection. -->
<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from "vue";
import { orchestratorDown } from "@lib/orchestrator/client";
import { controllerSession, useControllerGrant } from "./controller-session";
import { BASELINE_FILTER, DISARM_REASON, grantTitle, missedTitle, PROFILE_NAME } from "./controller-status";
import "@src/ui/native-controls.css";
import UiButton from "@src/ui/UiButton.vue";
import UiPopover from "@src/ui/UiPopover.vue";
import UiRow from "@src/ui/UiRow.vue";
import ProfileMark from "./ProfileMark.vue";
import StateGlyph from "./StateGlyph.vue";

const session = controllerSession();
const telemetry = session.telemetry;
/** The last telemetry outlives the orchestrator: with that gone, nothing is known. */
const unknown = computed(() => orchestratorDown.value !== null);
const connected = computed(() => telemetry.connected && !unknown.value);
const pending = computed(() => telemetry.pending && !unknown.value);
const connect = () => session.call("connect", undefined);
const disconnect = () => session.call("disconnect", undefined);

/** What the chip is drawn as. */
const look = computed(() => unknown.value || pending.value ? "unknown"
  : !connected.value ? "disconnected" : telemetry.safeMode ? "safe-mode" : telemetry.enabled ? "on" : "off");
const grant = useControllerGrant();

const tooltip = computed(() => {
  if (unknown.value) return "Controller state unknown · orchestrator stopped";
  if (pending.value) return "Controller connecting";
  if (!connected.value) return "Controller disconnected";
  const lines = [
    [telemetry.enabled ? "Controller enabled" : telemetry.enabling ? "Controller enabling" : "Controller connected, drivers off",
      telemetry.firmware && `firmware ${telemetry.firmware}`].filter(Boolean).join(" · "),
  ];
  if (telemetry.safeMode) lines.push("Safe mode: enable refused until reset");
  lines.push(grantTitle(telemetry.grant));
  if (telemetry.missedProfile) lines.push(missedTitle(telemetry.missedProfile, telemetry.grant));
  if (telemetry.disarm !== "none") lines.push(`Last disarm: ${DISARM_REASON[telemetry.disarm]}`);
  return lines.join("\n");
});

const open = ref(false);
const button = useTemplateRef<HTMLButtonElement>("button");
const ids = computed(() => `USB ${session.state.vendorId}:${session.state.productId}`);
const output = computed(() => !connected.value ? "—" : telemetry.enabled ? "On" : telemetry.enabling ? "Switching on" : "Off");
const profile = computed(() => connected.value ? PROFILE_NAME[telemetry.grant.profile] : "—");

onMounted(connect);
</script>

<template>
  <span class="controller ui-controls native-controls">
    <button ref="button" type="button" class="indicator" :class="look" :title="tooltip" :aria-label="tooltip">
      <span v-if="unknown" class="unknown-mark" aria-hidden="true">?</span>
      <ProfileMark v-if="connected" class="profile" :grant="grant" />
      <StateGlyph v-if="connected && telemetry.safeMode" class="safe" state="warning" :size="8" />
      <svg viewBox="0 0 24 24" class="icon">
        <rect class="body" x="5.29" y="5.29" width="13.42" height="13.42" rx="2" />
        <line class="body" x1="7.21" y1="0.5" x2="7.21" y2="5.29" />
        <line class="body" x1="12" y1="0.5" x2="12" y2="5.29" />
        <line class="body" x1="16.79" y1="0.5" x2="16.79" y2="5.29" />
        <line class="body" x1="7.21" y1="18.71" x2="7.21" y2="23.5" />
        <line class="body" x1="12" y1="18.71" x2="12" y2="23.5" />
        <line class="body" x1="16.79" y1="18.71" x2="16.79" y2="23.5" />
        <line class="body" x1="0.5" y1="16.79" x2="5.29" y2="16.79" />
        <line class="body" x1="0.5" y1="12" x2="5.29" y2="12" />
        <line class="body" x1="0.5" y1="7.21" x2="5.29" y2="7.21" />
        <line class="body" x1="18.71" y1="16.79" x2="23.5" y2="16.79" />
        <line class="body" x1="18.71" y1="12" x2="23.5" y2="12" />
        <line class="body" x1="18.71" y1="7.21" x2="23.5" y2="7.21" />
        <circle class="dot" cx="15.83" cy="8.17" r="0.96" />
        <g v-if="look === 'off' || look === 'disconnected'">
          <path class="body gap" d="M2 22 22 2" />
          <path class="body" d="M2 22 22 2" />
        </g>
      </svg>
    </button>
    <UiPopover v-model:open="open" :anchor="button" label="Controller">
      <div class="card">
        <strong :title="ids">Controller</strong>
        <UiRow label="Output"><template #value>{{ output }}</template></UiRow>
        <UiRow label="Profile" :title="connected ? grantTitle(telemetry.grant) : undefined"><template #value>{{ profile }}</template></UiRow>
        <UiRow v-if="connected && telemetry.grant.profile === 'baseline'" label="Filter"><template #value>{{ BASELINE_FILTER }}</template></UiRow>
        <UiButton v-if="connected" :title="`Disconnect from the controller · ${ids}`" :disabled="pending" @click="disconnect">Disconnect</UiButton>
        <UiButton v-else :title="unknown ? tooltip : `Connect to the controller · ${ids}`" :disabled="pending || unknown" @click="connect">Connect</UiButton>
      </div>
    </UiPopover>
  </span>
</template>

<style scoped>
.controller { display: inline-flex; font-size: var(--fs-body); -webkit-app-region: no-drag; }
.indicator {
  --color: var(--text-muted);
  position: relative; display: inline-grid; place-items: center; flex: none; inline-size: var(--h-control); block-size: var(--h-control);
  margin: 0; padding: 0; border: 0; border-radius: var(--radius); background: none; color: var(--color); font: inherit; cursor: pointer;
}
.indicator:hover, .indicator[aria-expanded="true"] { background: var(--tint-2); }
.indicator:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: 1px; }
.unknown { --color: var(--text-faint); }
.disconnected { --color: var(--danger-text); }
.safe-mode { --color: var(--warn); }
.on, .on:hover, .on[aria-expanded="true"] { --color: var(--bg-canvas); background: var(--accent-bright); }
.icon { inline-size: 16px; block-size: 16px; }
.body { fill: none; stroke: currentColor; stroke-miterlimit: 10; stroke-width: 1.92px; }
.gap { stroke: var(--bg-chrome); stroke-width: 6px; }
.dot { fill: currentColor; }
.unknown-mark { position: absolute; inset: 0; display: grid; place-items: center; color: var(--text-strong); font-size: var(--fs-label); font-weight: var(--fw-strong); pointer-events: none; }
.profile { position: absolute; inset: var(--sp-2) var(--sp-2) auto auto; pointer-events: none; }
.safe { position: absolute; inset: auto 0 0 auto; pointer-events: none; }
.card { display: grid; gap: var(--sp-2); inline-size: var(--w-slider-min); }
strong { font-size: var(--fs-title); }
</style>
