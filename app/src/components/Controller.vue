<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Title-bar controller indicator: connection and drive state by color, the
  granted profile and safe mode as corner marks, details in the tooltip.
-->
<script setup lang="ts">
import { computed, onMounted, useTemplateRef } from "vue";
import ElementSize from "@lib/element-size";
import { orchestratorDown } from "@lib/orchestrator/client";
import { controllerSession, useControllerGrant } from "./controller-session";
import { DISARM_REASON, grantTitle, missedTitle } from "./controller-status";
import ProfileMark from "./ProfileMark.vue";
import StateGlyph from "./StateGlyph.vue";

const session = controllerSession();
const telemetry = session.telemetry;
/** The last telemetry outlives the orchestrator: with that gone, nothing is known. */
const unknown = computed(() => orchestratorDown.value !== null);
const connected = computed(() => telemetry.connected && !unknown.value);
const pending = computed(() => telemetry.pending && !unknown.value);
const vendorId = computed({
  get: () => session.state.vendorId,
  set: (v: string) => (session.state.vendorId = v),
});
const productId = computed({
  get: () => session.state.productId,
  set: (v: string) => (session.state.productId = v),
});
const connect = () => session.call("connect", undefined);
const disconnect = () => session.call("disconnect", undefined);

const icon_style = computed(() => {
  if (unknown.value || pending.value) return { "--color": "var(--text-faint)" };
  if (!connected.value) return { "--color": "var(--danger-text)" };
  if (telemetry.safeMode) return { "--color": "var(--warn)" };
  if (!telemetry.enabled) return { "--color": "var(--ok)" };
  return { "--color": "var(--bg-canvas)", backgroundColor: "var(--accent-bright)" };
});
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

const idTitle = computed(() =>
  unknown.value ? tooltip.value : pending.value ? "Connecting" : connected.value ? "Connected — disconnect to edit" : undefined);

const indicator = useTemplateRef<HTMLDivElement>("indicator");
const size = new ElementSize(indicator);

onMounted(connect);
</script>

<template>
    <div class="indicator" ref="indicator" :style="icon_style" :title="tooltip">
        <span v-if="unknown" class="unknown" aria-hidden="true">?</span>
        <ProfileMark v-if="connected" class="profile" :grant="grant" />
        <StateGlyph v-if="connected && telemetry.safeMode" class="safe" state="warning" :size="8" />
        <svg viewBox="0 0 24 24" class="icon">
            <rect
                class="body"
                x="5.29"
                y="5.29"
                width="13.42"
                height="13.42"
                rx="2"
            ></rect>
            <line class="body" x1="7.21" y1="0.5" x2="7.21" y2="5.29"></line>
            <line class="body" x1="12" y1="0.5" x2="12" y2="5.29"></line>
            <line class="body" x1="16.79" y1="0.5" x2="16.79" y2="5.29"></line>
            <line class="body" x1="7.21" y1="18.71" x2="7.21" y2="23.5"></line>
            <line class="body" x1="12" y1="18.71" x2="12" y2="23.5"></line>
            <line
                class="body"
                x1="16.79"
                y1="18.71"
                x2="16.79"
                y2="23.5"
            ></line>
            <line class="body" x1="0.5" y1="16.79" x2="5.29" y2="16.79"></line>
            <line class="body" x1="0.5" y1="12" x2="5.29" y2="12"></line>
            <line class="body" x1="0.5" y1="7.21" x2="5.29" y2="7.21"></line>
            <line
                class="body"
                x1="18.71"
                y1="16.79"
                x2="23.5"
                y2="16.79"
            ></line>
            <line class="body" x1="18.71" y1="12" x2="23.5" y2="12"></line>
            <line class="body" x1="18.71" y1="7.21" x2="23.5" y2="7.21"></line>
            <circle class="dot" cx="15.83" cy="8.17" r="0.96"></circle>
        </svg>
        <div class="dropdown" :style="{ paddingTop: size.height + 'px' }">
            <div class="dropdown-intent">
                <div class="title">Controller Unit</div>
                <div class="config">
                    <span>Vendor ID:</span
                    ><input
                        v-model="vendorId"
                        :disabled="connected || pending || unknown"
                        :title="idTitle"
                    />
                </div>
                <div class="config">
                    <span>Product ID:</span
                    ><input
                        v-model="productId"
                        :disabled="connected || pending || unknown"
                        :title="idTitle"
                    />
                </div>
                <button v-if="!connected" :title="unknown ? tooltip : 'Connect to the controller'" @click="connect" :disabled="pending || unknown">
                    Connect
                </button>
                <button v-else title="Disconnect from the controller" @click="disconnect" :disabled="pending">
                    Disconnect
                </button>
            </div>
        </div>
    </div>
</template>

<style scoped lang="scss">
div.indicator {
    padding: 0.2em;
    border-radius: 0.2em;
    background-color: #0000;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: visible;
    position: relative;

    &:hover {
        outline: 1px solid var(--border-muted);

        & .dropdown {
            display: flex;
        }
    }

    .profile {
        position: absolute;
        top: 0.05em;
        right: 0.05em;
        --profile-mark-size: 0.4em;
        pointer-events: none;
    }

    .unknown {
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        color: var(--text-dim);
        font-size: 0.75em;
        font-weight: 700;
        pointer-events: none;
    }

    .safe {
        position: absolute;
        bottom: 0;
        right: 0;
        pointer-events: none;
    }

    svg.icon {
        width: 1.2em;
        height: 1.2em;

        .body {
            fill: none;
            stroke: var(--color);
            stroke-miterlimit: 10;
            stroke-width: 1.92px;
        }

        .dot {
            fill: var(--color);
        }
    }

    .dropdown {
        display: none;
        position: absolute;
        z-index: 1000;
        top: 0;
        right: 0;
        background-color: transparent;
        min-width: 20ch;

        .dropdown-intent {
            margin: 0.2em;
            padding: 0.5em;
            background-color: var(--bg-app);
            border: 1px solid var(--border-strong);
            border-radius: 4px;
            color: var(--text);
        }

        .title {
            font-weight: bold;
            margin-bottom: 0.5em;
            border-bottom: 2px solid var(--border-muted);
        }

        .config {
            font-size: 0.9em;
            display: flex;
            justify-content: space-between;
            align-items: center;
            border-bottom: 1px solid transparent;

            & > * {
                text-wrap: nowrap;
            }

            &:focus-within {
                border-bottom: 2px solid var(--border-muted);
            }

            margin: 0.4em 0;
        }

        input {
            width: 6ch;
            text-align: center;
            background: none;
            border: 2px solid transparent;
            color: var(--text-dim);
            outline: none !important;
            font-size: inherit;
            font-family: inherit;
        }

        button {
            width: 100%;
            text-align: center;
            margin-top: 0.5em;
        }

    }
}
</style>
